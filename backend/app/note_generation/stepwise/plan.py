"""Step catalog and plan contract for stepwise note regeneration.

``RegeneratePlan`` is the request data shape: every pipeline step of the note receives an
explicit ``keep`` or ``regenerate`` action. ``load_regeneration_context`` discovers those
steps and the source files each one reads, so the API validates a plan against the same
catalog that the regeneration page displays.
"""

from __future__ import annotations

import json
import os
from dataclasses import dataclass
from enum import Enum
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field

from app.core.config import settings
from app.document_parsing.helpers import (
    USER_LECTURE_PARSING_MODELS,
    USER_SLIDE_PARSING_MODELS,
    VIDEO_EXTENSIONS,
    saved_writer_selections,
)
from app.document_parsing.task_service import Task, TaskType, task_manager
from app.document_parsing.task_specs import RecordingSpec, SlidesSpec
from app.kernel.artifacts import stale_artifacts
from app.note_generation.chaptered.models import GenerationMode, Outline
from app.note_generation.chaptered.regenerate import (
    OutlineMissing,
    load_outline,
    saved_language,
    saved_writer_model,
)
from app.note_generation.stepwise import draft
from app.notes import note_helpers, source_materials_state
from app.notes.source_materials import SOURCE_CHANGE_FILE
from app.notes.source_materials_state import MaterialEntry
from app.shared.logger import get_logger
from app.shared.path_helper import UniversalFileHandler

logger = get_logger(__name__)

StepKind = Literal["slides", "transcript", "screenshots", "outline", "chapter", "repair", "note"]
SourceTag = Literal["slides", "media"]

STEP_SOURCE_KINDS: tuple[str, ...] = ("slides", "transcript", "screenshots")
NOTE_STEP_KINDS: tuple[str, ...] = ("outline", "chapter", "repair", "note")


class RegenerateStepAction(str, Enum):
    keep = "keep"
    regenerate = "regenerate"


class RegenerateStepChoice(BaseModel):
    """One step's decision: keep its saved output, or run it again."""

    model_config = ConfigDict(extra="forbid")

    id: str = Field(min_length=1, max_length=80)
    action: RegenerateStepAction
    model: str | None = Field(default=None, exclude_if=lambda value: value is None)
    provider: str | None = Field(default=None, exclude_if=lambda value: value is None)


class RegeneratePlan(BaseModel):
    """The regeneration request body shape: every catalog step with its action.

    The plan is carried as a JSON string in the ``plan`` form field and validated against
    the note's catalog; unknown ids, duplicate ids, missing steps, unavailable actions and
    plans that regenerate nothing are rejected with 422.
    """

    model_config = ConfigDict(extra="forbid")

    steps: list[RegenerateStepChoice] = Field(min_length=1, max_length=200)


class RegenerateStep(BaseModel):
    """One pipeline step of a note, as shown on the regeneration page."""

    id: str
    kind: StepKind
    title: str
    description: str = ""
    reads: list[SourceTag] = []
    depends_on: list[str] = []
    can_keep: bool
    can_regenerate: bool
    model: str | None = None
    provider: str | None = None
    model_purpose: str | None = None
    chapter_id: int | None = None
    stale: bool = False


class UnfinishedRegeneration(BaseModel):
    """A draft from an unfinished run whose plan still matches the note's catalog."""

    steps: list[RegenerateStepChoice]
    model: str
    provider: str
    language: str | None = None
    finished_chapters: list[int]


class NoteWriter(BaseModel):
    """The model and source of the newest task that wrote this note."""

    model: str
    provider: str


class RegenerateCatalog(BaseModel):
    """The note's regeneration steps plus the defaults the page starts from."""

    task_folder: str
    mode: GenerationMode
    note_model: str
    language: str
    suggest_points: bool = True
    writer: NoteWriter | None = None
    steps: list[RegenerateStep]
    unfinished: UnfinishedRegeneration | None = None


class NoteMissing(LookupError):
    """The task folder has no markdown note to regenerate."""


class OutlineUnreadable(RuntimeError):
    """The note has a chaptered outline file that cannot be parsed."""


class PlanValidationError(ValueError):
    """The submitted plan does not match the note's steps or the available actions."""


@dataclass
class SlideInputs:
    files: list[str]  # absolute paths of the local PDFs, aligned with ``file_keys``
    file_keys: list[str]  # storage keys recorded on the slides task (or derived from local files)
    original_filenames: list[str]  # aligned with ``file_keys``; the page-key hash uses these
    model: str | None
    spec: SlidesSpec
    has_images: bool
    provider: str = ""


@dataclass
class RecordingInputs:
    media_file: str | None
    media_key: str | None
    subtitle_file: str | None
    subtitle_key: str | None
    model: str | None
    spec: RecordingSpec
    provider: str = ""


@dataclass
class RegenerationContext:
    """The catalog plus the source inputs the stepwise pipeline runs on."""

    catalog: RegenerateCatalog
    task_folder: str
    outline: Outline | None
    slides: SlideInputs
    recording: RecordingInputs


def _default_parse_model(models: list[dict[str, Any]]) -> str | None:
    if models:
        model_id = models[0].get("id")
        if isinstance(model_id, str) and model_id:
            return model_id
    if settings.is_hosted_mode:
        try:
            from app.llm.endpoint_config_service import platform_model_ids

            ids = platform_model_ids()
            return ids[0] if ids else None
        except Exception:
            return None
    return None


def _result_dict(task: Task | None) -> dict[str, Any]:
    if task is None or not isinstance(task.result, dict):
        return {}
    return task.result


def _inputs(task: Task | None) -> dict[str, Any]:
    inputs = _result_dict(task).get("inputs")
    return inputs if isinstance(inputs, dict) else {}


def _task_provider(task: Task | None) -> str:
    """Provider recorded on the original parse task workflow, or empty for default routing."""
    workflow = _result_dict(task).get("workflow")
    if isinstance(workflow, dict):
        value = workflow.get("provider")
        if isinstance(value, str) and value.strip():
            return value.strip()
    return ""


def _is_stepwise_source(task: Task | None) -> bool:
    """True for a parse task created by a stepwise source step."""
    workflow = _result_dict(task).get("workflow")
    return isinstance(workflow, dict) and bool(workflow.get("stepwise_source"))


def _uploaded_task(tasks: list[Task], task_type: TaskType) -> Task | None:
    """Newest task of a type that came from a user upload rather than a stepwise source step."""
    candidates = [task for task in tasks if task.type == task_type]
    original = next((task for task in candidates if not _is_stepwise_source(task)), None)
    return original or (candidates[0] if candidates else None)


def _manifest_filenames(folder: str, root_files: set[str]) -> list[str]:
    """Original PDF names recorded in the folder's ``pdf_manifest.json``."""
    return source_materials_state.manifest_original_filenames(folder, root_files)


def _slide_sources(
    folder: str,
    root_files: set[str],
    entries: list[MaterialEntry],
    tasks: list[Task],
) -> tuple[list[str], list[str], list[str], list[str], Task | None]:
    """Stored slide sources, their original filenames, manifest names, and the newest slides task.

    Each entry's recorded key feeds the runtime slides processor; its original filename feeds
    the citation key hash. When no slide source file remains, manifest names still describe the
    original PDF for image-only regeneration.
    """
    latest = _uploaded_task(tasks, TaskType.SLIDES)
    keys: list[str] = []
    originals: list[str] = []
    local_files: list[str] = []
    for entry in source_materials_state.current_materials(entries, "slides", root_files):
        keys.append(entry.keys[0])
        originals.append(entry.original_name)
        local_files.append(os.path.join(folder, entry.relative_path))
    manifest_names = _manifest_filenames(folder, root_files) if not keys else []
    return keys, local_files, originals, manifest_names, latest


def _recording_sources(
    folder: str,
    root_files: set[str],
    entries: list[MaterialEntry],
    tasks: list[Task],
) -> tuple[str | None, str | None, str | None, str | None, Task | None]:
    """The stored media and subtitle keys and local paths, plus the newest recording task."""
    latest = _uploaded_task(tasks, TaskType.RECORDING)
    media_entry = next(iter(source_materials_state.current_materials(entries, "media", root_files)), None)
    subtitle_entry = next(iter(source_materials_state.current_materials(entries, "subtitle", root_files)), None)
    media_key = media_entry.keys[0] if media_entry is not None else None
    subtitle_key = subtitle_entry.keys[0] if subtitle_entry is not None else None
    media_file = os.path.join(folder, media_entry.relative_path) if media_entry is not None else None
    subtitle_file = (
        os.path.join(folder, subtitle_entry.relative_path) if subtitle_entry is not None else None
    )
    return media_file, media_key, subtitle_file, subtitle_key, latest


def _result_language(result: dict[str, Any]) -> str | None:
    regenerate = result.get("regenerate")
    workflow = result.get("workflow")
    for value in (
        regenerate.get("language") if isinstance(regenerate, dict) else None,
        result.get("language"),
        workflow.get("language") if isinstance(workflow, dict) else None,
    ):
        if isinstance(value, str) and value.strip():
            return value.strip()
    return None


def _task_language(tasks: list[Task]) -> str | None:
    """The note language recorded on a note task, preferring the newest note task."""
    for task in tasks:
        if task.type == TaskType.NOTE_GENERATION:
            language = _result_language(_result_dict(task))
            if language:
                return language
    for task in tasks:
        workflow = _result_dict(task).get("workflow")
        if isinstance(workflow, dict):
            value = workflow.get("language")
            if isinstance(value, str) and value.strip():
                return value.strip()
    return None


def _read_outline(folder: str, paths: set[str]) -> Outline | None:
    if "note_parts/outline.json" not in paths:
        return None
    try:
        return load_outline(folder)
    except OutlineMissing:
        raise OutlineUnreadable("The saved outline of this note could not be read") from None


def _has_pending_source_change(task_folder: str) -> bool:
    try:
        raw = UniversalFileHandler.read_file(
            os.path.join(task_folder, SOURCE_CHANGE_FILE), strict=True
        )
    except Exception:
        return False
    if not raw:
        return False
    try:
        data = json.loads(raw)
    except (TypeError, ValueError):
        return False
    if not isinstance(data, dict):
        return False
    kinds = data.get("kinds")
    return isinstance(kinds, list) and any(kind in ("slides", "media") for kind in kinds)


def _unfinished_regeneration(
    task_folder: str, steps: list[RegenerateStep]
) -> UnfinishedRegeneration | None:
    run = draft.load_run(task_folder)
    if run is None or set(run.steps) != {step.id for step in steps}:
        return None
    try:
        plan = RegeneratePlan.model_validate(
            {
                "steps": [
                    {"id": step.id, "action": run.steps[step.id]}
                    for step in steps
                ]
            }
        )
        validate_plan(plan, steps)
    except ValueError:
        return None
    if _has_pending_source_change(task_folder):
        return None
    finished = draft.finished_chapters(task_folder, run.model)
    return UnfinishedRegeneration(
        steps=plan.steps,
        model=run.model,
        provider=run.provider,
        language=run.language,
        finished_chapters=finished,
    )


def load_regeneration_context(
    task_folder: str, clerk_user_id: str, username: str | None = None
) -> RegenerationContext:
    """Discover the note's pipeline steps, source files and defaults from the task folder."""
    from app.learning.suggestion_tasks import suggestions_enabled

    short_id = os.path.basename(task_folder.rstrip("/"))
    paths = set(UniversalFileHandler.list_tree(task_folder))
    root_files = {path for path in paths if "/" not in path}

    if not any(
        name.lower().endswith(".md") and note_helpers._is_note_file(name) for name in root_files
    ):
        raise NoteMissing(short_id)

    tasks = [
        task
        for task in task_manager.get_all_tasks(clerk_user_id).values()
        if task.short_id == short_id
    ]
    tasks.sort(key=lambda task: task.created_at, reverse=True)

    entries = source_materials_state.ensure_state(
        username=username,
        task_folder=short_id,
        folder_path=task_folder,
        files=root_files,
        tasks={task.id: task for task in tasks},
    )
    slide_keys, slide_files, slide_originals, manifest_filenames, slides_task = _slide_sources(
        task_folder, root_files, entries, tasks
    )
    media_file, media_key, subtitle_file, subtitle_key, recording_task = _recording_sources(
        task_folder, root_files, entries, tasks
    )
    outline = _read_outline(task_folder, paths)
    mode: GenerationMode = "chaptered" if outline is not None else "single"

    has_slides_pages = "slides_img/all_pages.json" in paths
    has_slide_images = any(
        path.startswith("slides_img/") and path.lower().endswith((".png", ".jpg", ".jpeg"))
        for path in paths
    )
    has_slides_artifact = has_slides_pages
    slides_model = (slides_task.model if slides_task and slides_task.model else None) or _default_parse_model(
        USER_SLIDE_PARSING_MODELS
    )
    slides_spec = (
        SlidesSpec.from_task_result(slides_task.result) if slides_task is not None else SlidesSpec()
    )
    slides_included = bool(slide_keys) or has_slides_artifact or has_slide_images
    slides_can_regenerate = (bool(slide_keys) or has_slide_images) and bool(slides_model)
    slide_originals = slide_originals or manifest_filenames
    slides_inputs = SlideInputs(
        files=slide_files,
        file_keys=slide_keys,
        original_filenames=slide_originals,
        model=slides_model,
        spec=slides_spec,
        has_images=has_slide_images,
        provider=_task_provider(slides_task),
    )

    transcript_artifact = "transcription.vtt" in paths or "transcription.txt" in paths
    frames_artifact = "frames/all_pages.json" in paths
    has_frame_images = any(
        path.startswith("frames/") and path.lower().endswith((".jpg", ".jpeg", ".png"))
        for path in paths
    )
    media_extension = os.path.splitext(media_key or media_file or "")[1].lower()
    media_is_video = bool(media_key or media_file) and media_extension in VIDEO_EXTENSIONS
    recording_spec = (
        RecordingSpec.from_task_result(recording_task.result)
        if recording_task is not None
        else RecordingSpec()
    )
    recording_model = (recording_task.model if recording_task and recording_task.model else None) or (
        _default_parse_model(USER_LECTURE_PARSING_MODELS)
    )

    transcript_included = transcript_artifact or (
        recording_spec.transcript_enabled and bool(media_key or media_file or subtitle_key or subtitle_file)
    )
    transcript_can_regenerate = bool(media_key or media_file)
    screenshots_included = (
        frames_artifact
        or has_frame_images
        or (media_is_video and recording_spec.screenshot_enabled)
    )
    screenshots_can_regenerate = (
        media_is_video and recording_spec.screenshot_enabled and bool(recording_model)
    )
    recording_inputs = RecordingInputs(
        media_file=media_file,
        media_key=media_key,
        subtitle_file=subtitle_file,
        subtitle_key=subtitle_key,
        model=recording_model,
        spec=recording_spec,
        provider=_task_provider(recording_task),
    )

    try:
        stale = stale_artifacts(
            task_folder,
            "slides.page_analysis",
            "recording.transcript",
            "recording.page_analysis",
            "note.outline",
            "note.chapter",
            "note.final",
        )
    except Exception:
        logger.warning(
            "Could not read stale note artifacts for %s; treating sources as current",
            short_id,
            exc_info=True,
        )
        stale = set()

    source_steps: list[RegenerateStep] = []
    if slides_included:
        source_steps.append(
            RegenerateStep(
                id="slides",
                kind="slides",
                title="Lecture slides",
                description="Convert the slide PDFs to images and describe each page.",
                reads=["slides"],
                can_keep=has_slides_artifact,
                can_regenerate=slides_can_regenerate,
                model=slides_model,
                provider=_task_provider(slides_task) or None,
                model_purpose="slide_parsing",
                stale=("slides.page_analysis", "all_pages") in stale,
            )
        )
    if transcript_included:
        source_steps.append(
            RegenerateStep(
                id="transcript",
                kind="transcript",
                title="Recording transcript",
                description="Transcribe the recording into a timed transcript (or convert its subtitle file).",
                reads=["media"],
                can_keep=transcript_artifact,
                can_regenerate=transcript_can_regenerate,
                stale=("recording.transcript", "transcript") in stale,
            )
        )
    if screenshots_included:
        source_steps.append(
            RegenerateStep(
                id="screenshots",
                kind="screenshots",
                title="Recording screenshots",
                description="Sample frames from the video and describe the distinct screens.",
                reads=["media"],
                can_keep=frames_artifact,
                can_regenerate=screenshots_can_regenerate,
                model=recording_model,
                provider=_task_provider(recording_task) or None,
                model_purpose="lecture_parsing",
                stale=("recording.page_analysis", "all_pages") in stale,
            )
        )

    source_tags: list[SourceTag] = []
    if slides_included:
        source_tags.append("slides")
    if transcript_included or screenshots_included:
        source_tags.append("media")
    source_ids = [step.id for step in source_steps]
    has_possible_sources = bool(source_tags) and (
        any(step.can_regenerate for step in source_steps)
        or has_slides_pages
        or transcript_artifact
        or frames_artifact
    )

    latest_note_task = next((task for task in tasks if task.type == TaskType.NOTE_GENERATION), None)
    note_model = saved_writer_model(task_folder)
    if mode == "single" and latest_note_task and latest_note_task.model:
        note_model = latest_note_task.model
    language = saved_language(task_folder)
    if "note_parts/run.json" not in paths:
        language = _task_language(tasks) or language

    note_steps: list[RegenerateStep] = []
    if outline is not None:
        note_steps.append(
            RegenerateStep(
                id="outline",
                kind="outline",
                title="Outline",
                description="Plan the note's chapters from the current sources.",
                reads=source_tags,
                depends_on=source_ids,
                can_keep=True,
                can_regenerate=has_possible_sources,
                model=note_model,
                model_purpose="note_generation",
                stale=("note.outline", "outline") in stale,
            )
        )
        chapter_ids = [f"chapter:{chapter.id}" for chapter in outline.chapters]
        for chapter in outline.chapters:
            step_id = f"chapter:{chapter.id}"
            note_steps.append(
                RegenerateStep(
                    id=step_id,
                    kind="chapter",
                    title=f"Chapter {chapter.id}: {chapter.title}",
                    description=chapter.summary,
                    reads=source_tags,
                    depends_on=["outline", *source_ids],
                    can_keep=f"note_parts/ch_{chapter.id:02d}.md" in paths,
                    can_regenerate=has_possible_sources,
                    model=note_model,
                    model_purpose="note_generation",
                    chapter_id=chapter.id,
                    stale=("note.chapter", f"ch_{chapter.id:02d}") in stale,
                )
            )
        note_steps.append(
            RegenerateStep(
                id="repair",
                kind="repair",
                title="Render repair",
                description="Check KaTeX, markdown rules and citations, and repair failing blocks.",
                reads=source_tags,
                depends_on=["outline", *chapter_ids],
                can_keep=True,
                can_regenerate=True,
                model=note_model,
                model_purpose="note_generation",
            )
        )
    else:
        note_steps.append(
            RegenerateStep(
                id="note",
                kind="note",
                title="Note",
                description="Generate the whole note from the current sources.",
                reads=source_tags,
                depends_on=source_ids,
                can_keep=True,
                can_regenerate=has_possible_sources,
                model=note_model,
                model_purpose="note_generation",
                stale=("note.final", "note") in stale,
            )
        )

    steps = [*source_steps, *note_steps]
    writer_selection = next(iter(saved_writer_selections(short_id, clerk_user_id)), None)
    writer = (
        NoteWriter(model=writer_selection[0], provider=writer_selection[1])
        if writer_selection is not None
        else None
    )
    catalog = RegenerateCatalog(
        task_folder=short_id,
        mode=mode,
        note_model=note_model,
        language=language,
        suggest_points=suggestions_enabled(clerk_user_id, short_id),
        writer=writer,
        steps=steps,
        unfinished=_unfinished_regeneration(task_folder, steps),
    )
    return RegenerationContext(
        catalog=catalog,
        task_folder=task_folder,
        outline=outline,
        slides=slides_inputs,
        recording=recording_inputs,
    )


def validate_plan(plan: RegeneratePlan, steps: list[RegenerateStep]) -> None:
    """Check the plan covers every catalog step once and only asks for available actions."""
    by_id = {step.id: step for step in steps}
    selected: set[str] = set()
    for choice in plan.steps:
        if choice.id in selected:
            raise PlanValidationError(f"Duplicate step id: {choice.id}")
        selected.add(choice.id)
        step = by_id.get(choice.id)
        if step is None:
            raise PlanValidationError(f"Unknown step id: {choice.id}")
        if choice.model is not None or choice.provider is not None:
            if step.model_purpose not in ("slide_parsing", "lecture_parsing"):
                raise PlanValidationError(f"Step {choice.id} does not accept a parsing model")
            if not (choice.model or "").strip() or not (choice.provider or "").strip():
                raise PlanValidationError(f"Choose both a model and an endpoint for step {choice.id}")
        if choice.action == RegenerateStepAction.keep and not step.can_keep:
            raise PlanValidationError(f"Step {choice.id} has no saved output to keep")
        if choice.action == RegenerateStepAction.regenerate and not step.can_regenerate:
            raise PlanValidationError(f"Step {choice.id} cannot be regenerated")
    missing = [step.id for step in steps if step.id not in selected]
    if missing:
        raise PlanValidationError(f"Plan is missing steps: {', '.join(missing)}")
    if not any(choice.action == RegenerateStepAction.regenerate for choice in plan.steps):
        raise PlanValidationError("Choose at least one step to regenerate")
