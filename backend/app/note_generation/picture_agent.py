"""
LangGraph Agent for processing picture folders.

Orchestrates multi-threaded image analysis using the PictureProcessingAgent class,
which delegates to LangGraph state graphs for per-image processing.
"""

import asyncio
import json
import os
import time
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor, as_completed
from contextlib import AbstractContextManager, nullcontext
from typing import TYPE_CHECKING, Any, TypedDict

from langgraph.graph import END, StateGraph

from app.core.config import settings
from app.core.errors import capture_error
from app.document_parsing.task_service import TaskStatus
from app.gateway.billing import CallAttribution
from app.gateway.capabilities import Capability
from app.gateway.errors import (
    AgentProviderError,
    BillingBlockedError,
    GatewayError,
    GatewayNotFoundError,
    UpstreamError,
)
from app.gateway.service import GatewayChatService, get_chat_service
from app.llm.endpoint_config_service import EndpointNotFoundError
from app.llm.reply import reply_problem

# Import image analysis functions from the dedicated module
from app.note_generation.image_analysis import get_image_files
from app.note_generation.prompts import picture_prompt
from app.persistence.locking import retry_on_named_lock_timeout
from app.shared.logger import get_logger
from app.shared.path_helper import (
    StorageFaultGate,
    StorageReadError,
    StorageWriteError,
    UniversalFileHandler,
)
from app.shared.stage_inputs import file_sha256, input_sha256

if TYPE_CHECKING:
    from app.document_parsing.task_service import TaskManager


logger = get_logger(__name__)


def picture_input_sha256(image_sha: str) -> str:
    return input_sha256(prompt=picture_prompt, image=image_sha)


def worker_count(remaining: int) -> int:
    """Analysis threads for ``remaining`` images.

    ``PICTURE_AGENT_MAX_CONCURRENCY`` caps the threads (polite mode, default 15);
    ``0`` runs every remaining image at once (full mode).
    """
    cap = settings.PICTURE_AGENT_MAX_CONCURRENCY
    return max(1, remaining if cap <= 0 else min(remaining, cap))


# External Agent failures that concern one image; every other code ends the whole batch.
_SINGLE_IMAGE_AGENT_FAILURES = frozenset({"provider_error", "provider_permission_denied", "timeout"})


def _stops_remaining_images(exc: Exception) -> bool:
    """Whether the images still queued would meet the same failure."""
    if isinstance(exc, AgentProviderError):
        return exc.code not in _SINGLE_IMAGE_AGENT_FAILURES
    return isinstance(
        exc,
        (BillingBlockedError, EndpointNotFoundError, GatewayNotFoundError, StorageReadError, StorageWriteError),
    )


class PictureProcessingState(TypedDict):
    """Agent state for picture processing.

    Each image is processed independently — no cross-image context.
    """

    current_image_path: str
    current_image_index: int
    image_folder: str
    image_files: list[str]
    processed_results: dict[str, dict[str, Any]]
    output_dir: str
    checkpoint_dir: str | None
    model_name: str
    provider: str
    clerk_user_id: str
    splitter: Callable[[str], tuple[int, str] | None]
    input_sha256: str


class PictureProcessingAgent:
    """Agent for processing image folders using LangGraph."""

    def __init__(
        self,
        model_name: str,
        clerk_user_id: str,
        provider: str | None = None,
        task_id: str | None = None,
        task_manager: "TaskManager | None" = None,
        *,
        attribution: CallAttribution,
    ):
        """Initialize the agent with a gateway chat service for vision calls."""
        self.model_name = model_name
        self.provider = provider or ""
        self.attribution = attribution
        self.clerk_user_id = clerk_user_id
        self.task_id = task_id
        self.task_manager = task_manager
        self.should_cancel: Callable[[], bool] | None = None

        logger.info(f"[AGENT INIT] PictureProcessingAgent initializing for task={task_id}")
        logger.info(f"[AGENT INIT] Model: '{model_name}' | Provider: '{self.provider or 'active'}'")

        self.gpt_service: GatewayChatService = get_chat_service(
            clerk_user_id,
            provider,
            model_name,
            Capability.VISION,
            attribution=attribution,
        )
        self.provider = self.gpt_service.provider_id

        logger.info(f"[AGENT INIT] Gateway chat service ready for model='{model_name}'")

        # Build graph
        self.graph = self._build_graph()

    def _build_graph(self) -> StateGraph:
        """Build LangGraph state graph.

        Each image is processed as a single independent LLM call —
        no cross-image context accumulation.
        """
        workflow = StateGraph(PictureProcessingState)

        # Add nodes (no check_context — each image is fully independent)
        workflow.add_node("process_image", self._process_image_node)
        workflow.add_node("save_result", self._save_result_node)

        # Set entry point
        workflow.set_entry_point("process_image")

        # Add edges
        workflow.add_edge("process_image", "save_result")
        workflow.add_edge("save_result", END)

        return workflow.compile()

    def _raise_if_cancelled(self) -> None:
        if self.should_cancel is not None and self.should_cancel():
            raise asyncio.CancelledError("picture processing cancelled")

    def _invoke_with_retry(self, messages: list[dict[str, Any]], image_path: str) -> dict[str, Any]:
        """Run one vision call through the gateway, resending only failures that cannot pay twice."""
        attempts = 1 + max(0, settings.PICTURE_AGENT_MAX_RETRIES)
        last_error: Exception | None = None
        for attempt in range(1, attempts + 1):
            try:
                # A folder can outlive its local Endpoint. Reauthorize each image and retry.
                service = self.gpt_service
                if settings.is_local_mode:
                    service = get_chat_service(
                        self.clerk_user_id, self.provider, self.model_name, Capability.VISION, attribution=self.attribution
                    )
                return service.generate_response(
                    messages=messages,
                    model=self.model_name,
                )
            except GatewayError as exc:
                last_error = exc
                status = (exc.upstream_status or 0) if isinstance(exc, UpstreamError) else 0
                retryable = exc.resend_is_safe and (
                    not exc.reached_upstream
                    or isinstance(exc, AgentProviderError) and exc.retryable
                    or isinstance(exc, UpstreamError) and (status in {408, 409, 429} or status >= 500)
                )
                if not retryable or attempt >= attempts:
                    raise
                self._raise_if_cancelled()
                logger.warning(
                    "Picture analysis attempt %d/%d failed for %s; retrying",
                    attempt,
                    attempts,
                    os.path.basename(image_path),
                )
                time.sleep(min(30.0, 2.0 ** (attempt - 1)))
                self._raise_if_cancelled()
        assert last_error is not None
        raise last_error

    def _process_image_node(self, state: PictureProcessingState) -> PictureProcessingState:
        """Process current image — single independent LLM call."""
        current_image_path = state["current_image_path"]

        logger.info(f"Processing image: {current_image_path}")

        # Create messages (one image, one prompt, no cross-image context)
        messages = self.gpt_service.create_messages(picture_files=[current_image_path], prompt=picture_prompt)

        # Invoke the model through the gateway chat service.
        logger.info(
            f"[LLM CALL] Invoking LLM: model='{self.model_name}', provider='{self.provider}', task_id={self.task_id}"
        )
        logger.info(f"[LLM CALL] Processing image: {os.path.basename(current_image_path)}")

        # Plain text invocation — no structured output / JSON parsing.
        # The LLM returns raw markdown directly, avoiding JSON-in-code-fence issues
        # with third-party API proxies that don't support function-calling.
        response = self._invoke_with_retry(messages, current_image_path)
        problem = reply_problem(response)
        if problem is not None:
            raise ValueError(problem)
        content = response["choices"][0]["message"].get("content") or ""
        logger.info(f"[LLM RESPONSE] Received response for {os.path.basename(current_image_path)}")
        logger.debug(f"[LLM RESPONSE] Raw response length: {len(content)}")

        usage = response.get("usage") or {}
        total_tokens = int(usage.get("total_tokens") or 0)
        if total_tokens <= 0:
            total_tokens = int(usage.get("prompt_tokens") or 0) + int(usage.get("completion_tokens") or 0)
        if total_tokens > 0:
            logger.info(f"[LLM USAGE] {os.path.basename(current_image_path)}: total_tokens={total_tokens}")

        detailed_markdown = content.strip() if content else ""
        if not detailed_markdown:
            logger.warning(
                f"LLM returned empty content for {os.path.basename(current_image_path)}, "
                "treating as empty page (no meaningful content)"
            )
            detailed_markdown = "(This picture contains no extractable content.)"

        # Save result
        filename = os.path.basename(current_image_path)
        page_key = os.path.splitext(filename)[0]

        state["processed_results"][page_key] = {
            "detailed_markdown": detailed_markdown,
            "_total_tokens": total_tokens,
        }

        return state

    def _save_result_node(self, state: PictureProcessingState) -> PictureProcessingState:
        """Save result to JSON file and sync to S3 incrementally."""
        current_image_path = state["current_image_path"]
        filename = os.path.basename(current_image_path)
        page_key = os.path.splitext(filename)[0]

        result = state["processed_results"].get(page_key, {})

        # Save individual image JSON (local + S3 via UniversalFileHandler)
        output_dir = state["output_dir"]
        checkpoint = {**result, "input_sha256": state["input_sha256"]}
        serialized = json.dumps(checkpoint, ensure_ascii=False, indent=2)
        checkpoint_dir = state.get("checkpoint_dir")
        if checkpoint_dir:
            os.makedirs(checkpoint_dir, exist_ok=True)
            UniversalFileHandler.write_checkpoint(
                os.path.join(checkpoint_dir, f"{page_key}.json"),
                serialized,
            )
        os.makedirs(output_dir, exist_ok=True)
        single_json_path = os.path.join(output_dir, f"{page_key}.json")
        UniversalFileHandler.write_checkpoint(single_json_path, serialized)

        # Also sync the image itself to S3 immediately
        if UniversalFileHandler.ensure_file(current_image_path):
            UniversalFileHandler.upload_file(current_image_path)

        logger.info(f"[CHECKPOINT] Saved and synced result: {single_json_path}")

        return state

    def _process_image_task(self, state: PictureProcessingState) -> tuple[int, str, dict[str, Any], int]:
        """
        Helper function to process a single image in a thread.
        This runs the graph for one image.

        Returns:
            Tuple of (image_index, page_key, result_dict, total_tokens)
        """
        self._raise_if_cancelled()

        final_state = self.graph.invoke(state)

        current_image_path = state["current_image_path"]
        filename = os.path.basename(current_image_path)
        page_key = os.path.splitext(filename)[0]

        # The result for the current image is in the 'processed_results' of the final state
        result = final_state["processed_results"].get(page_key, {})
        total_tokens = result.pop("_total_tokens", 0)

        logger.info(
            f"Completed processing: {filename} ({state['current_image_index'] + 1}/{len(state['image_files'])})"
        )
        return (state["current_image_index"], page_key, result, total_tokens)

    def process_folder(
        self,
        folder_path: str,
        splitter: Callable[[str], tuple[int, str] | None],
        output_dir: str | None = None,
        max_workers: int | None = None,
        progress_start: int = 30,
        progress_end: int = 85,
        selected_files: list[str] | None = None,
        commit_lock: Callable[[], AbstractContextManager[None]] | None = None,
        after_overall_saved: Callable[[], None] | None = None,
        page_key_transform: Callable[[str], str] | None = None,
        describe_keys: set[str] | None = None,
        checkpoint_dir: str | None = None,
    ) -> tuple[dict[str, Any], int, list[dict[str, str]]]:
        """Process an entire folder of images (multi-threaded parallel).

        Args:
            folder_path: Image folder path
            splitter: Filename splitting function
            output_dir: Output directory, defaults to folder_path if None
            max_workers: Max thread count, auto-determined if None
            progress_start: Progress bar start value (default 30%)
            progress_end: Progress bar end value (default 85%)
            selected_files: Selected image basenames to describe; None processes every image.
            commit_lock: Optional lock factory held while saving all_pages.json
                and running `after_overall_saved`.
            after_overall_saved: Optional callback run after all_pages.json is written
                while `commit_lock` is held.
            page_key_transform: Optional mapping applied to page keys in the committed
                results and returned results; per-page checkpoint files keep original keys.
            describe_keys: Page keys the model may be called for; None allows every page.
                Other pages keep their checkpoint, or their entry in the saved all_pages.json.
                A requested key without an image is returned as failed.
            checkpoint_dir: Directory where each paid description is written first, before
                output_dir, so a cancelled or killed run keeps it for the next run.

        Returns:
            Tuple of (processing_results, total_tokens_consumed, failed_images).
            failed_images is a list of dicts with 'filename', 'error', 'page_key'.
        """
        if output_dir is None:
            output_dir = folder_path

        image_files = get_image_files(folder_path, splitter)
        if selected_files is not None:
            selected_names = {os.path.basename(name) for name in selected_files}
            selected_stems = {os.path.splitext(name)[0] for name in selected_names}
            image_files = [
                path
                for path in image_files
                if os.path.basename(path) in selected_names
                or os.path.splitext(os.path.basename(path))[0] in selected_stems
                or os.path.splitext(os.path.basename(path))[0] in selected_names
            ]
        # A requested page must come back either described or failed, so the caller can retry it.
        listed = {os.path.splitext(os.path.basename(path))[0] for path in image_files}
        missing_images = [
            {"filename": key, "error": "Image file not found", "page_key": key}
            for key in sorted((describe_keys or set()) - listed)
        ]
        if not image_files:
            logger.warning(f"No matching image files found in folder: {folder_path}")
            return {}, 0, missing_images

        # --- Checkpoint detection: skip already-processed images ---
        # A checkpoint that cannot be read, or cannot reach storage, raises here, before any model call.
        existing_results: dict[str, dict[str, Any]] = {}
        input_hashes: dict[str, str] = {}
        for image_path in image_files:
            page_key = os.path.splitext(os.path.basename(image_path))[0]
            may_describe = describe_keys is None or page_key in describe_keys
            if may_describe:
                # The model is excluded so a retry can switch models and keep paid descriptions.
                image_sha = file_sha256(image_path)
                input_hashes[page_key] = picture_input_sha256(image_sha)
            expected = input_hashes.get(page_key)
            output_checkpoint = os.path.join(output_dir, f"{page_key}.json")
            checkpoint = None
            if checkpoint_dir:
                checkpoint = self._load_page_checkpoint(
                    os.path.join(checkpoint_dir, f"{page_key}.json"), expected
                )
                if checkpoint is not None:
                    UniversalFileHandler.write_checkpoint(
                        output_checkpoint,
                        json.dumps(checkpoint, ensure_ascii=False, indent=2),
                    )
            if checkpoint is None:
                checkpoint = self._load_page_checkpoint(output_checkpoint, expected)
            if checkpoint is not None:
                existing_results[page_key] = self._without_bookkeeping(checkpoint)
                logger.info(f"[CHECKPOINT] Skipping already-processed: {page_key}")
        if describe_keys is not None:
            self._keep_saved_pages(existing_results, image_files, output_dir, describe_keys, page_key_transform)

        remaining_images = [
            img for img in image_files
            if (key := os.path.splitext(os.path.basename(img))[0]) not in existing_results
            and (describe_keys is None or key in describe_keys)
        ]

        if existing_results:
            logger.info(
                f"[CHECKPOINT] Resuming: {len(existing_results)} already done, "
                f"{len(remaining_images)} remaining out of {len(image_files)} total"
            )

        # Build O(1) lookup maps for ordering
        page_key_index_map: dict[str, int] = {
            os.path.splitext(os.path.basename(path))[0]: idx
            for idx, path in enumerate(image_files)
        }
        image_index_map: dict[str, int] = {
            path: idx for idx, path in enumerate(image_files)
        }

        if not remaining_images:
            logger.info("[CHECKPOINT] No image left to describe, skipping LLM calls")
            # Still need to rebuild all_pages.json from checkpointed results
            sorted_results = dict(
                sorted(existing_results.items(), key=lambda kv: page_key_index_map.get(kv[0], 0))
            )
            sorted_results = self._transform_page_keys(sorted_results, page_key_transform)
            overall_json_path = os.path.join(output_dir, "all_pages.json")
            self._write_overall_results(
                overall_json_path, sorted_results, commit_lock, after_overall_saved
            )
            self._sync_images_to_s3(output_dir, image_files)
            return sorted_results, 0, missing_images  # No LLM calls made, 0 tokens consumed

        # Auto-determine max_workers based on remaining image count
        if max_workers is None:
            max_workers = worker_count(len(remaining_images))

        logger.info(f"Found {len(remaining_images)} images to process, using up to {max_workers} threads")

        # Build task list only for remaining images
        tasks: list[PictureProcessingState] = []
        for _idx, image_path in enumerate(remaining_images):
            original_idx = image_index_map[image_path]
            page_key = os.path.splitext(os.path.basename(image_path))[0]
            state: PictureProcessingState = {
                "current_image_path": image_path,
                "current_image_index": original_idx,
                "image_folder": folder_path,
                "image_files": image_files,
                "processed_results": {},
                "output_dir": output_dir,
                "checkpoint_dir": checkpoint_dir,
                "model_name": self.model_name,
                "provider": self.provider,
                "clerk_user_id": self.clerk_user_id,
                "splitter": splitter,
                "input_sha256": input_hashes[page_key],
            }
            tasks.append(state)

        processed_results_list = []
        accumulated_tokens = 0
        errors = []
        # Total tasks includes checkpointed ones for progress calculation
        total_images = len(image_files)
        completed_so_far = len(existing_results)

        gate = StorageFaultGate()
        with ThreadPoolExecutor(max_workers=max_workers) as executor:
            future_to_task = {executor.submit(gate.run, self._process_image_task, task): task for task in tasks}

            progress_range = progress_end - progress_start

            for i, future in enumerate(as_completed(future_to_task)):
                if self.should_cancel is not None and self.should_cancel():
                    executor.shutdown(wait=True, cancel_futures=True)
                    raise asyncio.CancelledError("picture processing cancelled")
                try:
                    index, page_key, result, tokens = future.result()
                    processed_results_list.append((index, page_key, result))
                    accumulated_tokens += tokens
                except Exception as exc:
                    if _stops_remaining_images(exc):
                        # Queued images would be refused, sent without their picture or paid for
                        # without being saved; finished checkpoints stay for the retry.
                        executor.shutdown(wait=True, cancel_futures=True)
                        raise
                    # Log individual failures but don't send each to Sentry —
                    # the summary error at the end captures the full picture.
                    task = future_to_task[future]
                    error_msg = f"{os.path.basename(task['current_image_path'])}: {exc}"
                    logger.error(f"{task['current_image_path']} generated an exception: {exc}")
                    errors.append(error_msg)

                # Update progress accounting for checkpointed images
                if self.task_manager and self.task_id:
                    done_count = completed_so_far + i + 1
                    current_progress = progress_start + int((done_count / total_images) * progress_range)
                    self.task_manager.update_task_status(self.task_id, TaskStatus.PROCESSING, progress=current_progress)

        # Build structured failed_images list from errors
        failed_images: list[dict[str, str]] = []
        if errors:
            for error_entry in errors:
                # error_entry format: "filename.png: error message"
                parts = error_entry.split(": ", 1)
                filename = parts[0] if len(parts) > 1 else error_entry
                error_reason = parts[1] if len(parts) > 1 else "Unknown error"
                page_key = os.path.splitext(filename)[0]
                failed_images.append({
                    "filename": filename,
                    "error": error_reason,
                    "page_key": page_key,
                })

            error_summary = f"Image processing failed for {len(errors)}/{len(tasks)} images: " + "; ".join(errors[:3])
            if len(errors) > 3:
                error_summary += f" ... and {len(errors) - 3} more"

            if not processed_results_list and not existing_results:
                # Total failure — no images processed at all
                summary_exc = RuntimeError(error_summary)
                capture_error(summary_exc, context="picture-agent-batch")
                raise summary_exc

            # Partial failure — log warning, report to Sentry, but continue with successful results
            logger.warning(f"Partial failure: {error_summary}")
            capture_error(RuntimeError(error_summary), context="picture-agent-partial")

        # Merge checkpointed results with newly processed results
        processed_results_list.sort(key=lambda x: x[0])
        new_results = {page_key: result for index, page_key, result in processed_results_list}
        merged_results = {**existing_results, **new_results}

        # Sort by original image order
        all_page_keys_ordered = [
            os.path.splitext(os.path.basename(img))[0] for img in image_files
        ]
        sorted_results = {
            key: merged_results[key]
            for key in all_page_keys_ordered
            if key in merged_results
        }
        sorted_results = self._transform_page_keys(sorted_results, page_key_transform)

        # Save overall JSON (using UniversalFileHandler for S3 support)
        overall_json_path = os.path.join(output_dir, "all_pages.json")
        self._write_overall_results(
            overall_json_path, sorted_results, commit_lock, after_overall_saved
        )

        logger.info(
            f"Saved overall results: {overall_json_path} "
            f"({len(existing_results)} checkpointed + {len(new_results)} new, "
            f"total_tokens={accumulated_tokens})"
        )

        # Sync image files to S3 (if using object storage)
        self._sync_images_to_s3(output_dir, image_files)

        return sorted_results, accumulated_tokens, failed_images + missing_images

    def _load_page_checkpoint(self, json_path: str, expected_input_sha256: str | None) -> dict[str, Any] | None:
        """A paid description matching the expected input, or any when the page is not requested.

        Checking the input inside ``accept`` lets a stale stored copy fall through to this
        machine's newer copy left by a failed upload. A copy only this machine holds is stored
        before it is reused.
        """

        def accept(contents: list[str]) -> dict[str, Any] | None:
            result = self._parse_result(contents[0], json_path)
            if result is None:
                return None
            if expected_input_sha256 is not None and result.get("input_sha256") != expected_input_sha256:
                return None
            return result

        return UniversalFileHandler.load_checkpoint((json_path,), accept)

    def _without_bookkeeping(self, checkpoint: dict[str, Any]) -> dict[str, Any]:
        """Drop checkpoint bookkeeping so a reused result has the same shape as a new one."""
        return {
            key: value
            for key, value in checkpoint.items()
            if key not in {"input_sha256", "_total_tokens"}
        }

    def _read_saved_result(self, json_path: str) -> dict[str, Any] | None:
        """A saved result, or None when the file is absent or its content is unusable."""
        try:
            content = UniversalFileHandler.read_current_file(json_path)
        except UnicodeDecodeError as e:
            logger.warning(f"[CHECKPOINT] Undecodable file at {json_path}, ignoring it: {e}")
            return None
        return self._parse_result(content, json_path) if content else None

    def _parse_result(self, content: str, json_path: str) -> dict[str, Any] | None:
        try:
            return json.loads(content)
        except json.JSONDecodeError as e:
            logger.warning(f"[CHECKPOINT] Corrupt JSON at {json_path}, ignoring it: {e}")
            return None

    def _keep_saved_pages(
        self,
        results: dict[str, dict[str, Any]],
        image_files: list[str],
        output_dir: str,
        describe_keys: set[str],
        page_key_transform: Callable[[str], str] | None,
    ) -> None:
        """Carry over saved summary entries for pages this run neither describes nor has a checkpoint for."""
        saved = self._read_saved_result(os.path.join(output_dir, "all_pages.json")) or {}
        for image_path in image_files:
            page_key = os.path.splitext(os.path.basename(image_path))[0]
            if page_key in results or page_key in describe_keys:
                continue
            try:
                saved_key = page_key_transform(page_key) if page_key_transform else page_key
            except ValueError:
                continue  # an image outside the source files has no summary entry
            if saved_key in saved:
                results[page_key] = saved[saved_key]

    def _transform_page_keys(
        self,
        results: dict[str, Any],
        page_key_transform: Callable[[str], str] | None,
    ) -> dict[str, Any]:
        if page_key_transform is None:
            return results
        return {page_key_transform(key): value for key, value in results.items()}

    def _write_overall_results(
        self,
        overall_json_path: str,
        results: dict[str, Any],
        commit_lock: Callable[[], AbstractContextManager[None]] | None,
        after_overall_saved: Callable[[], None] | None,
    ) -> None:
        def lock_factory() -> AbstractContextManager[None]:
            return commit_lock() if commit_lock is not None else nullcontext()

        with retry_on_named_lock_timeout(lock_factory):
            # Callers clear failed pages once this returns, so the summary has to reach storage.
            if not UniversalFileHandler.write_file(
                overall_json_path,
                json.dumps(results, ensure_ascii=False, indent=2),
                require_s3_sync=True,
            ):
                raise StorageWriteError("Could not save the page results; try again later")
            if after_overall_saved is not None:
                after_overall_saved()

    def _sync_images_to_s3(self, output_dir: str, image_files: list[str]) -> None:
        """Sync image files to S3 storage."""
        try:
            for image_path in image_files:
                if UniversalFileHandler.ensure_file(image_path):
                    # Use upload_file for binary files (images)
                    # write_file is for text content only
                    UniversalFileHandler.upload_file(image_path)
                    logger.debug(f"Synced image to storage: {image_path}")
        except Exception as e:
            capture_error(e, context="picture-agent-s3-sync")
            logger.warning(f"Failed to sync images to S3: {e}")
