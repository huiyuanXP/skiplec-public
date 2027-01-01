"""Run paid note steps as steps of the ``note.generate`` recipe."""

import asyncio
import os
import re
import shutil
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import timedelta
from functools import partial
from typing import Literal

from pydantic import Field, field_validator

from app.core.errors import capture_error
from app.document_parsing.execution import dispatch_note_step, job_write_context
from app.document_parsing.helpers import (
    check_negative_balance,
    get_username_by_clerk_id,
    validate_user_model_access,
    writer_choice,
)
from app.document_parsing.run_liveness import settle_lost_run
from app.document_parsing.task_service import Task, TaskStatus, TaskType, task_manager
from app.gateway.billing import balance_refusal
from app.gateway.capabilities import Capability
from app.kernel import operations as ops
from app.kernel.artifact_legacy import record_chapter
from app.kernel.artifacts import (
    Artifact,
    get_artifact_store,
    input_lineage_of,
    record_text_artifact,
    workspace_for_task_folder,
    write_context,
)
from app.kernel.projection_locks import workspace_projection_lock
from app.kernel.recipe_runner import Outcome, RecipeRun, RunOptions, StepFailed
from app.llm.endpoint_config_service import resolve_endpoint_for_dispatch
from app.note_generation.chaptered import pipeline, render_check, writer
from app.note_generation.chaptered import recipe as chaptered_recipe
from app.note_generation.chaptered.models import Chapter, ChapterResult, Outline, RenderStats, SourceIndex, Usage
from app.note_generation.chaptered.regenerate import run_writer_model, saved_language
from app.note_generation.generate_note import get_lecture_name
from app.note_generation.render_operations import CheckedSource, load_repair_input, register_legacy_body
from app.note_generation.step_inputs import (
    NoteSources,
    load_note_sources,
    load_outline_head,
    resolve_note_folder,
    settle_note_parts,
)
from app.note_generation.stepwise import draft
from app.note_generation.topic import load_topic
from app.persistence.locking import NamedLockTimeout, named_lock
from app.shared.agents_bridge import AgentBridgeError
from app.shared.logger import get_logger
from app.shared.path_helper import StorageReadError, UniversalFileHandler
from app.shared.stage_inputs import input_sha256
from app.shared.user_paths import resolve_user_task_folder

logger = get_logger(__name__)
_BUSY = "A conflicting task is already running for this note"
_RUNNING = (TaskStatus.PENDING, TaskStatus.PROCESSING)
_BLOCKING = [
    TaskType.NOTE_GENERATION,
    TaskType.SLIDES,
    TaskType.RECORDING,
    TaskType.NOTE_ENRICHMENT,
    TaskType.NOTE_STEP,
]


class PaidStep(ops.OperationInput):
    task_id: str
    model: str | None = None
    provider: str = ""
    effort: Literal["off", "minimal", "low", "medium", "high", "xhigh"] = "medium"
    regenerate: bool = False


class PlanOutline(PaidStep):
    language: str | None = Field(default=None, max_length=32)


class WriteChapter(PlanOutline):
    chapter_id: int = Field(ge=1)


class RepairBlock(PaidStep):
    source: CheckedSource
    block_ids: list[str] = Field(min_length=1, max_length=render_check.MAX_BLOCKS)

    @field_validator("block_ids")
    @classmethod
    def unique_ids(cls, ids: list[str]) -> list[str]:
        return sorted(set(ids))


def _resolve(request: PaidStep, caller: ops.OperationCaller) -> str:
    return resolve_note_folder(caller.user, request.task_id)


_note_job = partial(
    ops.operation,
    output=ops.JobHandle,
    scope="notes:write",
    side_effect="write",
    idempotent=False,
    undo="none",
    mode="job",
    resolve=_resolve,
)


def _load_chapter(folder: str, chapter_id: int) -> tuple[Outline, Artifact, Chapter]:
    outline, head = load_outline_head(folder)
    for chapter in outline.chapters:
        if chapter.id == chapter_id:
            return outline, head, chapter
    raise ops.not_found(f"Chapter {chapter_id} not found")


@_note_job(
    "note.plan_outline",
    input=PlanOutline,
    description=(
        "Plan a chapter outline from parsed slides or recordings using the task_id from source.list. "
        "Poll job.get, then use the outline's chapter IDs with note.write_chapter."
    ),
)
def plan_outline(request: PlanOutline, call: ops.OperationCall) -> ops.JobHandle:
    load_note_sources(call.target)
    return start_note_step(request, call, "outline")


@_note_job(
    "note.write_chapter",
    input=WriteChapter,
    description=(
        "Write one chapter from the note's parsed sources and a chapter_id from note.plan_outline. "
        "Poll job.get and use note.merge when all chapters are ready."
    ),
)
def write_chapter(request: WriteChapter, call: ops.OperationCall) -> ops.JobHandle:
    load_note_sources(call.target)
    _load_chapter(call.target, request.chapter_id)
    return start_note_step(request, call, f"ch_{request.chapter_id:02d}")


@_note_job(
    "note.repair_block",
    input=RepairBlock,
    description=(
        "Repair selected Markdown blocks using the task_id, versioned source and block_ids from note.render_check. "
        "Poll job.get and preview the returned artifact (kind note.repair, key blocks, returned version) with "
        "note.propose_edit. Pass that artifact and the reviewed base_version to note.apply_edit to save the note."
    ),
)
def repair_block(request: RepairBlock, call: ops.OperationCall) -> ops.JobHandle:
    if request.source.version == 0:
        register_legacy_body(call.target, call.caller.user.username, request.task_id)
    source, markdown, citations = load_repair_input(call.target, request.source)
    media_type = (source.content_ref or {}).get("media_type") or ""
    if media_type.partition(";")[0].strip().lower() != "text/markdown":
        raise ops.conflict("Block repair requires a Markdown note")
    try:
        issues = render_check.check_markdown(markdown, citations).issues
    except AgentBridgeError as exc:
        raise ops.OperationError("unavailable", 503, "Markdown render check unavailable") from exc
    if unknown := set(request.block_ids) - issues.keys():
        raise ops.not_found(f"Unknown blocks: {', '.join(sorted(unknown))}")
    if not any(issues[key] for key in request.block_ids):
        raise ops.conflict("Selected blocks already render correctly")
    return start_note_step(request, call, "repair")


def _check_active(short_id: str, user_id: str, step: str) -> None:
    for in_flight in task_manager.get_incomplete_tasks_by_folder(short_id, user_id):
        settle_lost_run(in_flight)
    for task in task_manager.get_incomplete_tasks_by_folder(short_id, user_id, task_types=[TaskType.NOTE_STEP]):
        # Three 15-minute chapter attempts plus retry waits fit within an hour.
        task_manager.expire_task(
            task.id, idle=timedelta(hours=1), error_message="The previous note step was interrupted. Run it again."
        )
    for task in task_manager.get_incomplete_tasks_by_folder(short_id, user_id, task_types=_BLOCKING):
        if task.type == TaskType.NOTE_GENERATION and task.status == TaskStatus.AWAITING_OUTLINE_REVIEW:
            continue
        if task.type == TaskType.NOTE_STEP:
            workflow = (task.result or {}).get("workflow", {})
            active = workflow.get("family") or workflow.get("step")
            if active and "outline" not in (active, step) and active != step:
                continue
        raise ops.conflict(_BUSY)


def start_note_step(request: PaidStep, call: ops.OperationCall, step: str) -> ops.JobHandle:
    user = call.caller.user
    short_id = request.task_id
    needs = Capability.CHAT if step == "outline" else Capability.TOOLS
    model, provider = writer_choice(
        user,
        short_id,
        request.model,
        request.provider,
        needs=needs,
        legacy_model=run_writer_model(call.target),
    )
    provider = resolve_endpoint_for_dispatch(
        user.clerk_user_id, provider, model, needs=needs
    )
    validate_user_model_access(user.effective_role, model, "note_generation", provider)
    check_negative_balance(user.clerk_user_id)
    params = request.model_dump(mode="json", exclude={"task_id"})
    params.update(model=model, provider=provider)
    if isinstance(request, PlanOutline):
        params.update(language=request.language or saved_language(call.target), chapter_id=params.get("chapter_id"))
    return start_step_job(short_id, user.clerk_user_id, step, lambda: params, dispatch_note_step)


@contextmanager
def step_slot(short_id: str, user_id: str, family: str) -> Iterator[None]:
    """Check and reserve the step in the same critical section as note regeneration."""
    try:
        with named_lock(f"note-regenerate:{user_id}:{short_id}", timeout=5):
            _check_active(short_id, user_id, family)
            yield
    except NamedLockTimeout as exc:
        raise ops.conflict(_BUSY) from exc


def start_step_job(
    short_id: str,
    user_id: str,
    step: str,
    prepare_input: Callable[[], dict],
    dispatch: Callable[..., None],
    *,
    family: str | None = None,
) -> ops.JobHandle:
    label = "source" if family else "note"
    with step_slot(short_id, user_id, family or step):
        # Source checks can register legacy inputs. Only the admitted request should write them.
        params = prepare_input()
        workflow = {"task_folder": short_id, "step": step, "input": params}
        if family:
            workflow["family"] = family
        task = task_manager.create_task(
            task_type=TaskType.NOTE_STEP,
            model=params.get("model") or "",
            original_filename=f"{label.title()} step {step} for {short_id}",
            clerk_user_id=user_id,
            short_id=short_id,
            result={"workflow": workflow},
        )
    try:
        dispatch(task_id=task.id)
    except Exception as exc:
        message = capture_error(exc, context=f"{label}-step-dispatch")
        task_manager.update_task_status(task.id, TaskStatus.FAILED, error_message=message[:500])
        raise ops.OperationError("failed", 500, f"Failed to start {label} step") from exc
    return ops.JobHandle(job_id=task.id, status="pending")


def _should_stop(task_id: str) -> bool:
    if task_manager.should_stop(task_id):
        return True
    current = task_manager.get_task(task_id, strict=True)
    return current is None or current.status not in _RUNNING


def _clear_drafts(directory: str) -> None:
    try:
        for path in UniversalFileHandler.list_files(directory, strict=True):
            if not UniversalFileHandler.remove(path, strict=True):
                raise OSError(f"Could not remove {path}")
        shutil.rmtree(directory, ignore_errors=True)
    except Exception:
        logger.warning("Could not clear completed note step drafts in %s", directory, exc_info=True)


@dataclass(frozen=True)
class _Step:
    task: Task
    folder: str
    key: str
    params: dict

    @property
    def draft_dir(self) -> str:
        return os.path.join(self.folder, ".note_steps", self.key)

    def progress(self, name: str, percent: int) -> None:
        if _should_stop(self.task.id) or not task_manager.update_task_status(
            self.task.id, TaskStatus.PROCESSING, progress=percent, current_step=name
        ):
            raise asyncio.CancelledError

    def complete(self, artifact: Artifact | None, reused: bool, usage: Usage, **details) -> None:
        assert artifact is not None  # Saving with an explicit lineage always returns the artifact.
        result = {
            "artifact": {"kind": artifact.kind, "key": artifact.key, "version": artifact.version},
            "reused": reused,
            "usage": (Usage() if reused else usage).model_dump(),
            **details,
        }
        if task_manager.update_task_status(
            self.task.id, TaskStatus.COMPLETED, progress=100, current_step="completed", result={"step": result}
        ):
            _clear_drafts(draft.draft_dir(self.draft_dir) if self.key == "repair" else self.draft_dir)


def _run_options(step: _Step) -> RunOptions:
    params = step.params
    return RunOptions(
        model=params["model"],
        effort=params["effort"],
        endpoint=params["provider"],
        clerk_user_id=step.task.clerk_user_id,
        task_id=step.task.id,
        should_stop=partial(task_manager.should_stop, step.task.id),
    )


def run_note_step(task_id: str) -> None:
    task = task_manager.get_task(task_id, strict=True)
    if not task or task.type != TaskType.NOTE_STEP or not task.result:
        raise RuntimeError(f"Task {task_id} is not a note step")
    if task.status not in _RUNNING:
        return
    try:
        username = get_username_by_clerk_id(task.clerk_user_id)
        if not username or not task.short_id:
            raise RuntimeError("Task owner or folder not found")
        folder = resolve_user_task_folder(username, task.short_id)
        workflow = task.result["workflow"]
        step = _Step(task, folder, workflow["step"], workflow["input"])
        with (
            write_context(job_write_context(task)),
            pipeline.note_run(folder, _run_options(step), scope=step.key) as run,
        ):
            step.progress("starting", 1)
            if step.key == "outline":
                _plan(step, run, load_note_sources(folder))
            elif step.key == "repair":
                _repair(step, run)
            elif step.key == f"ch_{step.params['chapter_id']:02d}":
                _write(step, run, load_note_sources(folder))
            else:
                raise RuntimeError("Unknown note step")
    except (asyncio.CancelledError, writer.GenerationCancelled) as exc:
        # The guarded Celery runner handles generation cancellation at the job boundary.
        raise writer.GenerationCancelled(task_id) from exc
    except Exception as exc:
        message = capture_error(exc, context="note-step")
        task_manager.update_task_status(task_id, TaskStatus.FAILED, error_message=message[:1000])


class _StepRepairCheckpoint(chaptered_recipe.RepairCheckpoint):
    def __init__(self, step: _Step, source: Artifact):
        super().__init__(os.path.join(draft.draft_dir(step.draft_dir), "repair"))
        self.step = step
        self.source = source
        self.matching: Artifact | None = None
        self.saved_content: str | None = None

    def load(self, fingerprint: str) -> Outcome | None:
        cached = super().load(fingerprint)
        if self.step.params["regenerate"]:
            return cached
        store = get_artifact_store()
        head = store.head(self.source.workspace, "note.repair", "blocks")
        if head is None or head.params_hash != fingerprint:
            return cached
        self.matching = head
        self.saved_content = store.read_text(head)
        if cached or self.progress:
            return cached
        if self.saved_content is None:
            raise StorageReadError("Could not read the saved repair")
        stats = RenderStats.model_validate(head.validation_report)
        return Outcome(
            "repair",
            "Render repair",
            value=chaptered_recipe.RepairedNote(self.saved_content, stats),
            status="done",
            reused=True,
            fingerprint=fingerprint,
        )

    def save(self, outcome: Outcome) -> None:
        if isinstance(outcome.value, chaptered_recipe.RepairedNote) and outcome.value.stats.repaired_blocks:
            super().save(outcome)


def _repair(step: _Step, run: RecipeRun) -> None:
    params = step.params
    try:
        source, markdown, citations = load_repair_input(step.folder, CheckedSource.model_validate(params["source"]))
    except ops.OperationError as exc:
        raise RuntimeError(exc.detail) from exc
    block_ids: list[str] = params["block_ids"]
    model, effort = params["model"], params["effort"]
    fingerprint = input_sha256(
        markdown=markdown,
        block_ids=block_ids,
        citations=(
            {
                "slides": sorted(citations.slide_keys),
                "frames": sorted(citations.frame_secs),
                "duration": citations.duration_sec,
                "aliases": citations.slide_aliases,
            }
            if citations
            else None
        ),
        model=model,
        effort=effort,
    )
    step.progress("repairing", 10)
    checkpoint = _StepRepairCheckpoint(step, source)
    inputs = chaptered_recipe.NoteInputs(
        index=SourceIndex(task_folder=step.folder, items=[]),
        texts={},
        aliases={},
        language="",
        publish=False,
        repair=chaptered_recipe.RepairScope(
            checkpoint=checkpoint,
            fingerprint=fingerprint,
            block_ids=tuple(block_ids),
            fallback=False,
            snapshots=False,
        ),
        sources=citations,
    )
    try:
        repaired = run.execute(inputs, given={"merge": markdown})
    except StepFailed as exc:
        outcomes = run.outcomes.get("repair") or []
        raise RuntimeError((outcomes[0].error if outcomes else None) or str(exc)) from exc
    outcome = run.outcomes["repair"][0]
    candidate, stats = repaired.markdown, repaired.stats

    step.progress("saving", 90)
    if not stats.repaired_blocks:
        message = f"Blocks still have rendering issues: {', '.join(stats.remaining_ids)}"
        if refusal := balance_refusal(step.task.clerk_user_id):
            raise RuntimeError(f"{refusal}. {message}") from refusal
        raise RuntimeError(message)
    report = stats.model_dump()
    lineage = input_lineage_of(source)
    if _should_stop(step.task.id):
        raise asyncio.CancelledError
    matching = checkpoint.matching
    if (
        matching
        and checkpoint.saved_content == candidate
        and matching.input_lineage == lineage
        and matching.validation_report == report
    ):
        saved = matching
    else:
        saved = record_text_artifact(
            step.folder,
            "note.repair",
            "blocks",
            candidate,
            media_type="text/markdown",
            producer="operation:note.repair_block",
            params_hash=fingerprint,
            input_lineage=lineage,
            validation_report=report,
        )
    step.complete(saved, outcome.reused, outcome.usage, repaired=stats.repaired_ids, remaining=stats.remaining_ids)


def _check_outline(folder: str, original: Artifact | None) -> None:
    settle_note_parts(folder)
    current = get_artifact_store().head(workspace_for_task_folder(folder), "note.outline", "outline")
    if (current.version if current else None) != (original.version if original else None):
        raise RuntimeError("The source outline changed during generation. Run the step again.")


def _preserve_chapters(folder: str, keep: int) -> None:
    """Keep a readable artifact for every chapter the shorter outline will prune."""
    for path in UniversalFileHandler.list_files(writer.parts_dir(folder), "ch_*.md", strict=True):
        match = re.fullmatch(r"ch_(\d+)\.md", os.path.basename(path))
        if match and (chapter_id := int(match[1])) > keep:
            markdown = UniversalFileHandler.read_current_file(path)
            if markdown is None:
                raise StorageReadError(f"Could not read chapter {chapter_id} before pruning")
            record_chapter(folder, chapter_id, markdown)


def _matches_plan(head: Artifact, plan: pipeline.OutlinePlan, sources: NoteSources) -> bool:
    store = get_artifact_store()
    index = store.head(head.workspace, "note.source_index", "source_index")
    return (
        index is not None
        and index.input_lineage == sources.lineage
        # Pipeline outlines list the index first, while explicit lineage appends it.
        and head.input_lineage
        in (input_lineage_of(*sources.artifacts, index), input_lineage_of(index, *sources.artifacts))
        and store.read_json(index, migrate=False) == plan.index.model_dump(mode="json")
        and store.read_json(head, migrate=False) == plan.outline.model_dump(mode="json")
    )


def _plan(step: _Step, run: RecipeRun, sources: NoteSources) -> None:
    workspace = workspace_for_task_folder(step.folder)
    settle_note_parts(step.folder)
    original = get_artifact_store().head(workspace, "note.outline", "outline")
    params = step.params
    index = sources.index(step.folder)
    step.progress("generating", 10)
    inputs = chaptered_recipe.NoteInputs(
        index=index,
        texts=sources.texts,
        aliases=sources.aliases,
        language=params["language"],
        lecture_name=get_lecture_name(step.folder),
        topic=load_topic(step.folder),
        reuse=not params["regenerate"],
        draft_dir=step.draft_dir,
        publish=False,
    )
    try:
        outline = run.execute(inputs, until="outline")
    except StepFailed:
        pipeline.outline_failure(run)
        raise
    outcome = run.outcomes["outline"][0]
    if outcome.status == "fallback":
        raise RuntimeError("The model returned no usable outline in two attempts. Try note.outline_skeleton.")
    plan = pipeline.OutlinePlan(
        index,
        sources.texts,
        outline,
        outcome.usage,
        outcome.reused,
        aliases=sources.aliases,
        fallback=None,
        input_sha256=outcome.fingerprint,
    )
    step.progress("saving", 90)
    with workspace_projection_lock("note.outline", workspace):
        keep = len(plan.outline.chapters)
        _check_outline(step.folder, original)
        _preserve_chapters(step.folder, keep)
        if _should_stop(step.task.id):
            raise asyncio.CancelledError
        reuse_head = original if plan.reused and original and _matches_plan(original, plan, sources) else None
        saved = pipeline.save_outline_plan(step.folder, plan, lineage=sources.lineage, reuse_head=reuse_head)
        writer.prune_chapter_parts(step.folder, keep=keep)
    step.complete(saved, plan.reused, plan.usage)


def _write(step: _Step, run: RecipeRun, sources: NoteSources) -> None:
    params = step.params
    outline, original, chapter = _load_chapter(step.folder, params["chapter_id"])
    index = sources.index(step.folder)
    lineage = input_lineage_of(original, *sources.artifacts)
    step.progress("generating", 10)
    others = {
        c.id: ("", ChapterResult(chapter_id=c.id, status="done", chars=0, model=params["model"], input_sha256=""))
        for c in outline.chapters
        if c.id != chapter.id
    }
    inputs = chaptered_recipe.NoteInputs(
        index=index,
        texts=sources.texts,
        aliases=sources.aliases,
        language=params["language"],
        lecture_name=get_lecture_name(step.folder),
        topic=load_topic(step.folder),
        reuse=not params["regenerate"],
        draft_dir=step.draft_dir,
        publish=False,
        kept=others,
    )
    try:
        run.execute(inputs, given={"outline": outline}, until="chapters")
    except StepFailed:
        pass
    outcomes = run.outcomes.get("chapters") or []
    outcome = next((item for item in outcomes if item.key == step.key), None)
    if outcome is None:
        raise RuntimeError("Chapter generation failed")
    step.progress("saving", 90)
    if outcome.status != "done":
        if refusal := balance_refusal(step.task.clerk_user_id):
            raise refusal
        raise RuntimeError(outcome.error or "Chapter generation failed")
    markdown = outcome.value.markdown
    result = chaptered_recipe.describe(chapter, outcome, params["model"])
    with workspace_projection_lock("note.outline", original.workspace):
        if _should_stop(step.task.id):
            raise asyncio.CancelledError
        _check_outline(step.folder, original)
        store = get_artifact_store()
        head = store.head(original.workspace, "note.chapter", step.key)
        matches = outcome.reused and head and head.input_lineage == lineage and store.read_text(head) == markdown
        saved = writer.save_chapter(
            step.folder, markdown, result, chapter=chapter, lineage=lineage, reuse_head=head if matches else None
        )
    step.complete(saved, outcome.reused, outcome.usage)
