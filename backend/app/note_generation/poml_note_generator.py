"""
Note generation orchestration using POML prompts.

Contains the high-level functions for generating notes (markdown and HTML)
from task folders, including task context loading, retry logic, streaming,
and LaTeX conversion. Template building is delegated to poml_templates.py.
"""

import os
import re
import time
from collections.abc import Generator

from app.core.errors import capture_error
from app.gateway.billing import CallAttribution
from app.gateway.capabilities import Capability
from app.gateway.errors import AgentProviderError, BillingBlockedError, GatewayError
from app.gateway.service import get_chat_service

# Import template builders and models from the dedicated module
from app.note_generation.poml_templates import (
    generate_html_note_prompt_poml,
    generate_note_prompt_poml,
)
from app.note_generation.topic import load_topic
from app.shared.logger import get_logger
from app.shared.windows_encoding import apply_utf8_patches

# Apply Windows UTF-8 patches before POML operations
apply_utf8_patches()

logger = get_logger(__name__)

# POML_TRACE_DIR = os.path.join(os.path.dirname(__file__), "pomlruns")
# os.makedirs(POML_TRACE_DIR, exist_ok=True)
# poml.set_trace(trace_dir=POML_TRACE_DIR)
# logger.info(f"POML tracing enabled, trace directory: {POML_TRACE_DIR}")


def convert_latex_to_markdown_math(content: str) -> str:
    """
    Convert LaTeX math notation to Markdown math notation.
    - \\[...\\] -> $$...$$ (display math)
    - \\(...\\) -> $...$ (inline math)
    """
    content = re.sub(r"\\\[(.*?)\\\]", r"$$\1$$", content, flags=re.DOTALL)
    content = re.sub(r"\\\((.*?)\\\)", r"$\1$", content, flags=re.DOTALL)
    return content


def _call_gpt_with_poml(
    prompt_params: dict,
    model: str,
    provider: str | None,
    clerk_user_id: str,
    max_tokens: int | None = None,
    operation_name: str = "GPT",
    task_id: str | None = None,
) -> str:
    """Call the gateway chat service with POML parameters.

    Returns:
        The model's content string. Raises RuntimeError on errors and
        InsufficientBalanceError when the account balance is negative.
    """
    gpt_service = get_chat_service(
        clerk_user_id,
        provider,
        model,
        Capability.CHAT,
        attribution=CallAttribution("note_generation", task_id=task_id),
    )
    messages = prompt_params.pop("messages")
    request_params = {**prompt_params, "model": model}
    if max_tokens:
        request_params["max_tokens"] = max_tokens

    try:
        response = gpt_service.generate_response(messages=messages, **request_params)
    except (AgentProviderError, BillingBlockedError):
        raise
    except GatewayError as exc:
        raise RuntimeError(f"GPT error: {exc.message}") from exc

    if "choices" not in response:
        logger.error(f"[{operation_name}] Unexpected response format: {list(response.keys())}")
        raise RuntimeError("GPT response missing 'choices' field")

    content = response["choices"][0]["message"]["content"]
    return content if content is not None else ""


def _generate_note_internal(
    lecture_name: str,
    subtitle: str,
    model: str,
    provider: str | None,
    picture_info: str | None,
    frames_picture_info: str | None,
    max_tokens: int | None,
    clerk_user_id: str,
    language: str | None = None,
    html_mode: bool = False,
    task_id: str | None = None,
    topic: str | None = None,
) -> str:
    """Internal helper for note generation (both markdown and HTML).

    Returns:
        The generated content string.
    """
    effective_language = language or "English"
    logger.info(f"[NOTE GEN] Selected language: {effective_language}")

    if html_mode:
        prompt_params = generate_html_note_prompt_poml(
            lecture_name,
            subtitle,
            picture_info,
            frames_picture_info,
            effective_language,
            topic,
        )
        op_name = "HTML_NOTE_GEN"
        logger.info(
            f"[HTML NOTE GEN] Generating for: {lecture_name}, model={model}, provider={provider}, language={effective_language}"
        )
    else:
        prompt_params = generate_note_prompt_poml(
            lecture_name,
            subtitle,
            picture_info,
            frames_picture_info,
            effective_language,
            topic,
        )
        op_name = "NOTE_GEN"
        logger.info(
            f"[NOTE GEN] Generating for: {lecture_name}, model={model}, provider={provider}, language={effective_language}"
        )

    content = _call_gpt_with_poml(
        prompt_params,
        model,
        provider,
        clerk_user_id,
        max_tokens,
        operation_name=op_name,
        task_id=task_id,
    )

    logger.info(f"{'HTML note' if html_mode else 'Note'} generation complete: {len(content)} characters")
    return content


def generate_note_with_poml(
    lecture_name: str,
    subtitle: str,
    model: str = "gpt-4o-mini",
    provider: str | None = None,
    picture_info: str | None = None,
    frames_picture_info: str | None = None,
    language: str = "English",
    max_tokens: int | None = None,
    clerk_user_id: str = "",
    task_id: str | None = None,
    topic: str | None = None,
) -> str:
    """Generate markdown notes using POML prompts.

    Returns:
        The markdown content.
    """
    return _generate_note_internal(
        lecture_name,
        subtitle,
        model,
        provider,
        picture_info,
        frames_picture_info,
        max_tokens,
        clerk_user_id,
        language=language,
        html_mode=False,
        task_id=task_id,
        topic=topic,
    )


def generate_html_note_with_poml(
    lecture_name: str,
    subtitle: str,
    model: str = "gpt-4o-mini",
    provider: str | None = None,
    picture_info: str | None = None,
    frames_picture_info: str | None = None,
    language: str = "中文",
    max_tokens: int | None = None,
    clerk_user_id: str = "",
    task_id: str | None = None,
    topic: str | None = None,
) -> str:
    """Generate HTML notes using POML prompts.

    Returns:
        The HTML content.
    """
    return _generate_note_internal(
        lecture_name,
        subtitle,
        model,
        provider,
        picture_info,
        frames_picture_info,
        max_tokens,
        clerk_user_id,
        language=language,
        html_mode=True,
        task_id=task_id,
        topic=topic,
    )


def _load_task_context(
    task_folder: str,
    max_retries: int = 5,
    retry_delay: float = 2.0,
) -> dict:
    """Load common context data from a task folder for note generation.

    This function implements retry logic to handle race conditions where files
    may not be immediately available after task completion (e.g., S3 upload
    in progress or eventual consistency delays).

    Args:
        task_folder: Path to the task folder
        max_retries: Maximum number of retry attempts (default: 5)
        retry_delay: Delay between retries in seconds (default: 2.0)

    Raises:
        FileNotFoundError: If required files are missing after all retries
    """
    from app.note_generation.generate_note import (
        get_lecture_name,
        read_all_pages_json,
        read_transcription_file,
    )

    def read_json_info(subdir: str) -> str | None:
        json_path = os.path.join(task_folder, subdir, "all_pages.json")
        result = read_all_pages_json(json_path)
        return result[0] if result and result[0] else None

    def try_load_content() -> tuple[str | None, str | None, str | None, list[str]]:
        """Attempt to load content files. Returns (subtitle, slides, frames, missing_items)."""
        subtitle = read_transcription_file(task_folder)
        picture_info = read_json_info("slides_img")
        frames_picture_info = read_json_info("frames")

        has_subtitle = subtitle is not None and len(subtitle.strip()) > 0
        has_slides = picture_info is not None and len(picture_info.strip()) > 0
        has_frames = frames_picture_info is not None and len(frames_picture_info.strip()) > 0

        missing = []
        if not has_subtitle:
            missing.append("transcription file (transcription.vtt or transcription.txt)")
        if not has_slides:
            missing.append("slides is not provided")
        if not has_frames:
            missing.append("frames is not provided")

        return subtitle, picture_info, frames_picture_info, missing

    topic = load_topic(task_folder)

    # Retry loop to handle race condition with S3 uploads
    for attempt in range(max_retries + 1):
        subtitle, picture_info, frames_picture_info, missing_items = try_load_content()

        # Success if we have at least one content source
        if len(missing_items) < 3:  # At least one of the three is available
            if attempt > 0:
                logger.info(f"[NOTE GEN] Files became available after {attempt} retries")
            break

        # All content missing - retry if we have attempts left
        if attempt < max_retries:
            logger.warning(
                f"[NOTE GEN] Content not ready (attempt {attempt + 1}/{max_retries + 1}), "
                f"missing: {missing_items}. Retrying in {retry_delay}s..."
            )
            time.sleep(retry_delay)
        else:
            # All retries exhausted
            raise FileNotFoundError(
                f"No content available for note generation after {max_retries + 1} attempts. "
                f"Missing: {', '.join(missing_items)}. "
                f"Please ensure slides/recording processing completed successfully before generating notes."
            )

    # We have at least some content - log what we found
    has_subtitle = subtitle is not None and len(subtitle.strip()) > 0
    has_slides = picture_info is not None and len(picture_info.strip()) > 0
    has_frames = frames_picture_info is not None and len(frames_picture_info.strip()) > 0
    logger.info(f"[NOTE GEN] Content loaded - subtitle: {has_subtitle}, slides: {has_slides}, frames: {has_frames}")

    # pdf_refs no longer needed: hash info is now embedded directly in
    # slides all_pages.json keys (e.g., "a1b2c3d4_001" instead of "page_001")

    return {
        "lecture_name": get_lecture_name(task_folder),
        "subtitle": subtitle or "no subtitle found, just use other information to generate note",
        "picture_info": picture_info,
        "frames_picture_info": frames_picture_info,
        "topic": topic,
    }


def generate_markdown_note_from_task(
    task_folder: str,
    model: str,
    language: str = "中文",
    max_tokens: int | None = None,
    provider: str | None = None,
    clerk_user_id: str = "",
    write_note: bool = True,
    task_id: str | None = None,
) -> str:
    """
    Generate Markdown note from a task folder using POML.

    This is the primary note generation function - generates note.md
    with proper image references for frontend Markdown rendering.

    Returns:
        The converted Markdown content. Raises exception on failure.

    Raises:
        FileNotFoundError: If required files are missing
        RuntimeError: If model returns an error or generation fails
    """
    from app.note_generation.chaptered.merge import finalize_single_note

    logger.info(f"[MARKDOWN NOTE GEN] Starting for task: {task_folder}")
    logger.info(f"[MARKDOWN NOTE GEN] Model: {model}, Provider: {provider}, Language: {language}")

    ctx = _load_task_context(task_folder)

    md_content = generate_note_with_poml(
        lecture_name=ctx["lecture_name"],
        subtitle=ctx["subtitle"],
        model=model,
        provider=provider,
        picture_info=ctx["picture_info"],
        frames_picture_info=ctx["frames_picture_info"],
        language=language,
        max_tokens=max_tokens,
        clerk_user_id=clerk_user_id,
        task_id=task_id,
        topic=ctx["topic"],
    )

    if not md_content:
        raise RuntimeError(
            "Model returned empty content. Please try a different model or check your API configuration."
        )

    converted_content = finalize_single_note(md_content, task_folder)

    md_note_path = os.path.join(task_folder, "note.md")
    if write_note:
        from app.notes import note_store

        try:
            note_store.save_note_in_folder(
                task_folder, converted_content, source="generate", file_name="note.md", language=language
            )
            logger.info(f"Markdown note saved to: {md_note_path}")
        except Exception:
            logger.error(f"Failed to save Markdown note to: {md_note_path}", exc_info=True)

    return converted_content


def generate_markdown_note_stream(
    task_folder: str,
    model: str,
    language: str = "中文",
    max_tokens: int | None = None,
    provider: str | None = None,
    clerk_user_id: str = "",
    deadline: float | None = None,
    task_id: str | None = None,
) -> Generator[str, None, None]:
    """
    Generate Markdown note from a task folder using streaming.

    Yields content chunks as they arrive from the LLM.
    Final yield is "[DONE]" on success or "[ERROR]: <message>" on failure.

    Note: This does NOT save the file - the caller should collect
    all chunks and save the final content.
    """
    try:
        logger.info(f"[STREAMING NOTE GEN] Starting for task: {task_folder}")
        logger.info(f"[STREAMING NOTE GEN] Model: {model}, Provider: {provider}, Language: {language}")

        ctx = _load_task_context(task_folder)

        prompt_params = generate_note_prompt_poml(
            ctx["lecture_name"],
            ctx["subtitle"],
            ctx["picture_info"],
            ctx["frames_picture_info"],
            language,
            ctx["topic"],
        )

        gpt_service = get_chat_service(
            clerk_user_id,
            provider,
            model,
            Capability.CHAT,
            attribution=CallAttribution("note_generation", task_id=task_id),
        )

        messages = prompt_params.pop("messages")
        request_params = {**prompt_params, "model": model}
        if max_tokens:
            request_params["max_tokens"] = max_tokens
        if deadline is not None:
            timeout = deadline - time.monotonic()
            if timeout <= 0:
                raise TimeoutError("Note generation exceeded the run deadline")
            request_params["timeout"] = timeout
            request_params["deadline"] = deadline

        for chunk in gpt_service.generate_response_stream(messages=messages, **request_params):
            if chunk.startswith("[ERROR]:"):
                yield chunk
                return
            if chunk.startswith("[USAGE]:"):
                # Forward usage signal to the caller
                yield chunk
                continue
            yield chunk

        yield "[DONE]"

    except Exception as e:
        capture_error(e, context="markdown-note-stream")
        logger.error(
            "Streaming note generation failed",
            exc_info=True,
            extra={
                "event_domain": "processing",
                "event_action": "markdown_note_stream",
                "event_outcome": "failure",
            },
        )
        yield f"[ERROR]: {str(e)}"
