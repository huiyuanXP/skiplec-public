"""Shared recipe steps for describing slide pages and recording frames."""

import json
import os
from collections.abc import Callable
from dataclasses import dataclass, field
from functools import partial
from typing import Literal

from app.core.config import settings
from app.core.errors import capture_error
from app.document_parsing.description_carryover import parse_picture_checkpoint, picture_input_sha256
from app.document_parsing.sidenote_handler import record_recording_page_analysis, record_slide_page_analysis
from app.gateway.errors import AgentProviderError
from app.kernel.artifacts import Artifact
from app.kernel.projection_locks import folder_projection_lock
from app.kernel.recipe_runner import EMPTY, Ask, CallFailed, Outcome, RecipeRun, ReplyRejected, RunOptions, StepWork
from app.kernel.recipes import Step
from app.llm.base_service import BaseGPTService
from app.llm.gpt_handler import gpt_handler
from app.note_generation.prompts import picture_prompt
from app.persistence.locking import retry_on_named_lock_timeout
from app.shared.logger import get_logger
from app.shared.path_helper import StorageReadError, StorageWriteError, UniversalFileHandler
from app.shared.stage_inputs import file_sha256
from app.shared.task_folders import DRAFT_DIR, note_folder

logger = get_logger(__name__)

_SINGLE_IMAGE_FAILURES = {"provider_error", "provider_permission_denied", "timeout"}


@dataclass(frozen=True)
class Selection:
    folder: str
    splitter: Callable[[str], tuple[int, str] | None]
    names: list[str] | None = None
    warnings: list[str] = field(default_factory=list)
    page_key: Callable[[str], str] | None = None
    describe_keys: frozenset[str] | None = None

    def published_key(self, key: str) -> str:
        return self.page_key(key) if self.page_key else key


@dataclass(frozen=True)
class ImageDescriptions:
    folder: str | None
    artifact: Artifact | None
    total_tokens: int
    failed_images: list[dict[str, str]]
    warnings: list[str]
    reused: bool


def image_options(
    *,
    clerk_user_id: str,
    task_id: str,
    model: str,
    provider: str,
    should_stop: Callable[[], bool] = lambda: False,
    on_progress: Callable[[str, int, int], None] = lambda step, done, total: None,
) -> RunOptions:
    def choose_model() -> tuple[str | None, str]:
        config = gpt_handler.get_endpoint_config(clerk_user_id, provider, model)
        return config.endpoint_id, model

    cap = settings.PICTURE_AGENT_MAX_CONCURRENCY
    return RunOptions(
        clerk_user_id=clerk_user_id,
        task_id=task_id,
        choose_model=choose_model,
        effort=None,
        retry_wait=1.0,
        concurrency=cap if cap > 0 else 100_000,
        should_stop=should_stop,
        on_progress=on_progress,
    )


def image_progress(start: int, end: int, report: Callable[[int], object]) -> Callable[[str, int, int], None]:
    """Report each new percentage once after the caller sets the initial progress."""
    last = start

    def progress(step: str, done: int, total: int) -> None:
        nonlocal last
        if step == "describe" and total:
            percent = start + done * (end - start) // total
            if percent != last:
                report(percent)
                last = percent

    return progress


def _images(selection: Selection) -> list[str]:
    names = None
    if selection.names is not None:
        names = {os.path.basename(name) for name in selection.names}
        names |= {os.path.splitext(name)[0] for name in names}
    images = []
    for path in UniversalFileHandler.list_files(selection.folder, strict=True):
        match = selection.splitter(os.path.basename(path))
        if match and (names is None or os.path.splitext(match[1])[0] in names):
            images.append(match)
    images.sort(key=lambda item: item[0])
    return [name for _, name in images]


def _saved_pages(folder: str) -> dict:
    path = os.path.join(folder, "all_pages.json")
    try:
        content = UniversalFileHandler.read_current_file(path)
    except UnicodeDecodeError:
        logger.warning("Unreadable page descriptions in %s", path)
        return {}
    return parse_picture_checkpoint(content, path) or {}


@dataclass(frozen=True)
class _Page:
    image: str
    output: str
    draft: str | None

    def read(self, expected: str | None) -> dict | None:
        def accept(contents: list[str]) -> dict | None:
            value = parse_picture_checkpoint(contents[0], self.output)
            if value is None or (expected is not None and value.get("input_sha256") != expected):
                return None
            return value

        value = UniversalFileHandler.load_checkpoint((self.draft,), accept) if self.draft else None
        if value is not None:
            UniversalFileHandler.write_checkpoint(self.output, json.dumps(value, ensure_ascii=False, indent=2))
        else:
            value = UniversalFileHandler.load_checkpoint((self.output,), accept)
        if value is None:
            return None
        return {k: v for k, v in value.items() if k not in {"input_sha256", "_total_tokens"}}

    def load(self, fingerprint: str) -> Outcome | None:
        # Planning reads every checkpoint under the run lock before any image can incur a charge.
        return None

    def save(self, outcome: Outcome) -> None:
        data = {**outcome.value, "_total_tokens": outcome.usage.total_tokens, "input_sha256": outcome.fingerprint}
        content = json.dumps(data, ensure_ascii=False, indent=2)
        if self.draft:
            UniversalFileHandler.write_checkpoint(self.draft, content)
        UniversalFileHandler.write_checkpoint(self.output, content)

    def describe(self, ask: Ask) -> dict[str, str]:
        try:
            messages = BaseGPTService.create_messages(picture_files=[self.image], prompt=picture_prompt)
        except (StorageReadError, StorageWriteError):
            raise
        except Exception as exc:
            raise CallFailed(str(exc)) from exc
        try:
            markdown = ask(messages, str.strip)
        except ReplyRejected as exc:
            if exc.problem != EMPTY:
                raise
            markdown = "(This picture contains no extractable content.)"
        except CallFailed as exc:
            cause = exc.__cause__
            if isinstance(cause, AgentProviderError) and cause.code not in _SINGLE_IMAGE_FAILURES:
                raise cause from None
            raise
        return {"detailed_markdown": markdown}


def _describe(run: RecipeRun) -> list[StepWork | Outcome]:
    selection: Selection = run.value("select")
    if selection.names == []:
        return []
    folder = selection.folder
    task, directory = os.path.split(os.path.abspath(folder))
    note = note_folder(task)
    keys = selection.describe_keys
    saved = _saved_pages(folder) if keys is not None else {}
    items: list[StepWork | Outcome] = []
    for name in _images(selection):
        key = os.path.splitext(name)[0]
        image = os.path.join(folder, name)
        draft = os.path.join(note, DRAFT_DIR, directory, f"{key}.json") if note != task else None
        page = _Page(image, os.path.join(folder, f"{key}.json"), draft)
        # A retry can switch models while keeping every paid description for the same image and prompt.
        fingerprint = picture_input_sha256(file_sha256(image)) if keys is None or key in keys else None
        value = page.read(fingerprint)
        if value is None and fingerprint is None:
            try:
                value = saved.get(selection.published_key(key))
            except ValueError:
                continue  # An image outside the source files has no summary entry.
        if value is not None:
            items.append(Outcome(key, name, value, reused=True))
        elif fingerprint is not None:
            items.append(StepWork(key, name, page.describe, fingerprint, checkpoint=page))
    return items


def _publish(run: RecipeRun, *, source: str) -> ImageDescriptions:
    selection: Selection = run.value("select")
    results = run.outcomes["describe"]
    failures = [
        {"filename": item.label, "error": item.error or "Unknown error", "page_key": item.key}
        for item in results
        if item.status == "failed"
    ]
    pages = {selection.published_key(item.key): item.value for item in results if item.status == "done"}
    if failures:
        count = sum(not item.reused for item in results)
        details = "; ".join(f"{item['filename']}: {item['error']}" for item in failures[:3])
        if len(failures) > 3:
            details += f" ... and {len(failures) - 3} more"
        error = RuntimeError(f"Image processing failed for {len(failures)}/{count} images: {details}")
        if not pages:
            capture_error(error, context="picture-agent-batch")
            raise error
        logger.warning("Partial failure: %s", error)
        capture_error(error, context="picture-agent-partial")
    # A requested page comes back either described or failed, so the caller can retry it.
    for key in sorted((selection.describe_keys or frozenset()) - {item.key for item in results}):
        failures.append({"filename": key, "error": "Image file not found", "page_key": key})

    folder = selection.folder if selection.names != [] else None
    artifact = None
    if folder is not None and pages:
        task = os.path.dirname(os.path.abspath(folder))
        record = record_slide_page_analysis if source == "slides" else record_recording_page_analysis
        with retry_on_named_lock_timeout(lambda: folder_projection_lock(f"{source}.page_analysis", task)):
            if not UniversalFileHandler.write_file(
                os.path.join(folder, "all_pages.json"),
                json.dumps(pages, ensure_ascii=False, indent=2),
                require_s3_sync=True,
            ):
                raise StorageWriteError("Could not save the page results; try again later")
            artifact = record(task, pages)

    return ImageDescriptions(
        folder,
        artifact,
        run.usage.total_tokens,
        failures,
        selection.warnings,
        not failures and not any(item.attempts for item in results),
    )


def image_steps(*, source: Literal["slides", "recording"], images: str, description: str) -> tuple[Step, Step]:
    operation = "slides.describe_pages" if source == "slides" else "recording.describe_frames"
    return (
        Step(
            name="describe",
            description="Describe the selected images in Markdown, reusing matching checkpoints.",
            prompt=picture_prompt,
            inputs=(images,),
            produces=description,
            tools=(operation,),
            per="image",
            attempts=1 + max(0, settings.PICTURE_AGENT_MAX_RETRIES),
            max_tokens=None,
            temperature=0.7,
            correct_replies=False,
            plan=_describe,
        ),
        Step(
            name="publish",
            description="Publish the ordered descriptions and report failed images.",
            prompt=(
                f"Poll job.get for the {operation} job. Check failed_images and read the published "
                f"{source}.page_analysis with artifact.get."
            ),
            inputs=(description,),
            produces=f"{source}.page_analysis",
            tools=("job.get", "artifact.get"),
            compute=partial(_publish, source=source),
        ),
    )
