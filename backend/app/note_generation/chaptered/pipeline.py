"""Chaptered note pipeline: source index -> outline -> parallel chapters -> merge -> render repair.

``generate_chaptered_note`` writes ``{task_folder}/note.md`` and
``{task_folder}/note_parts/{source_index.json, outline.json, ch_NN.md, ch_NN.meta.json, run.json}``.
The four steps run through the ``note.generate`` recipe; the functions here adapt the public
entry points, events, manifest, note save and existing callers to that recipe.
"""

from __future__ import annotations

import asyncio
import os
import time
import uuid
from collections.abc import Callable, Iterator, Mapping
from contextlib import contextmanager
from dataclasses import dataclass
from typing import Literal, cast

from app.core.config import settings
from app.kernel.recipe_runner import RecipeRun, RunOptions, StepFailed, recipe_run
from app.note_generation.chaptered import recipe as chaptered_recipe
from app.note_generation.chaptered import writer
from app.note_generation.chaptered.models import (
    Chapter,
    ChapterResult,
    Generation,
    GenerationMode,
    Outline,
    OutlineFallback,
    RenderStats,
    RunManifest,
    SourceIndex,
    StageName,
    StageTiming,
    Usage,
)
from app.note_generation.chaptered.source_index import (
    build_source_index,
    load_source_texts_with_aliases,
)
from app.note_generation.chaptered.writer import (
    EventSink,
    GenerationCancelled,
    parts_dir,
    prune_chapter_parts,
)
from app.note_generation.topic import load_topic
from app.notes.source_materials_state import pdf_hash_aliases
from app.shared.logger import get_logger
from app.shared.path_helper import UniversalFileHandler

logger = get_logger(__name__)

GENERATION_MODES: tuple[GenerationMode, ...] = ("single", "chaptered")


def resolve_generation_mode(requested: str | None = None) -> GenerationMode:
    """Request value, else ``NOTE_GENERATION_MODE``, else ``single``."""
    mode = (requested or settings.NOTE_GENERATION_MODE or "single").strip().lower()
    if mode not in GENERATION_MODES:
        raise ValueError(f"Unknown note generation mode: {mode!r} (expected one of {GENERATION_MODES})")
    return mode  # type: ignore[return-value]


outline_input_sha256 = chaptered_recipe.outline_input_sha256
merge_note = chaptered_recipe.merge_note
begin_generation = chaptered_recipe.begin_generation
finish_generation = chaptered_recipe.finish_generation
pause_generation = chaptered_recipe.pause_generation
resume_language = chaptered_recipe.resume_language


@dataclass(frozen=True)
class OutlinePlan:
    """The outline of a task plus what producing it cost; ``reused`` marks a saved outline with unchanged inputs."""

    index: SourceIndex
    texts: dict[str, str]
    outline: Outline
    usage: Usage
    reused: bool
    aliases: Mapping[str, str] | None = None
    fallback: OutlineFallback | None = None
    input_sha256: str = ""
    generation: Generation | None = None


def outline_event(outline: Outline) -> dict:
    """The ``outline`` stream event: the chapter list writers are about to run on."""
    return {
        "type": "outline",
        "lecture_title": outline.lecture_title,
        "chapters": [
            {"id": c.id, "title": c.title, "summary": c.summary, "max_chars": c.max_chars} for c in outline.chapters
        ],
    }


def save_outline_plan(
    task_folder: str, plan: OutlinePlan, *, lineage: dict | None = None, reuse_head=None
):
    """Persist a plan built with ``save=False`` as the note's current outline and metadata."""
    return chaptered_recipe.save_outline(
        task_folder,
        plan.index,
        plan.outline,
        plan.input_sha256,
        plan.fallback,
        generation=plan.generation.id if plan.generation else None,
        lineage=lineage,
        reuse_head=reuse_head,
    )


def plan_reviewed_outline(
    task_folder: str,
    outline: Outline,
    *,
    model: str,
    language: str = "中文",
    effort: str | None = "medium",
    lecture_name: str | None = None,
    provider: str | None = None,
    index: SourceIndex | None = None,
    generation: Generation | None = None,
) -> OutlinePlan:
    """Build the unsaved plan for a user-reviewed outline using the pipeline's input hash."""
    source_index = index or build_source_index(task_folder)
    texts, aliases = load_source_texts_with_aliases(task_folder)
    input_sha = outline_input_sha256(
        source_index,
        model,
        effort,
        language,
        chaptered_recipe.outline_lecture_name(task_folder, lecture_name),
        provider,
        load_topic(task_folder),
    )
    return OutlinePlan(
        source_index,
        texts,
        outline,
        Usage(),
        reused=False,
        aliases=aliases,
        input_sha256=input_sha,
        generation=generation,
    )


@contextmanager
def note_run(task_folder: str, options: RunOptions, *, scope: str | None = None) -> Iterator[RecipeRun]:
    """Run the ``note.generate`` recipe under its folder lock, mapping cancellation to ``GenerationCancelled``."""
    try:
        with recipe_run("note.generate", task_folder, options, scope=scope) as run:
            yield run
    except asyncio.CancelledError as exc:
        raise GenerationCancelled("note generation cancelled") from exc


def _outline_options(
    *,
    model: str,
    effort: str | None,
    provider: str | None,
    clerk_user_id: str,
    task_id: str | None,
    should_stop: Callable[[], bool] | None,
    deadline: float | None,
) -> RunOptions:
    return RunOptions(
        model=model,
        effort=effort,
        endpoint=provider,
        clerk_user_id=clerk_user_id or "",
        task_id=task_id,
        should_stop=should_stop or (lambda: False),
        deadline=deadline,
    )


def outline_failure(run: RecipeRun) -> None:
    outcomes = run.outcomes.get("outline") or []
    if outcomes:
        outcome = outcomes[0]
        if isinstance(outcome.cause, BaseException):
            raise outcome.cause
        raise RuntimeError(outcome.error or "Outline generation failed")


def plan_outline(
    task_folder: str,
    model: str = "claude-opus-5-5",
    effort: str | None = "medium",
    *,
    language: str = "中文",
    lecture_name: str | None = None,
    clerk_user_id: str = "",
    provider: str | None = None,
    reuse: bool = True,
    deadline: float | None = None,
    should_stop: Callable[[], bool] | None = None,
    task_id: str | None = None,
    save: bool = True,
    draft_dir: str | None = None,
    index: SourceIndex | None = None,
    texts: dict[str, str] | None = None,
    aliases: dict[str, str] | None = None,
    publish: Callable[[OutlinePlan], None] | None = None,
    resume: bool = False,
) -> OutlinePlan:
    """Build the source index and the outline through the recipe's ``outline`` step.

    ``provider`` is the outline source: an Endpoint id or an external Agent source such as ``agent:codex``.
    ``reuse`` asks for a saved outline with unchanged inputs; ``resume`` continues an unfinished
    whole-note generation from its saved outline. ``save=False`` returns the plan without replacing note_parts;
    ``publish`` runs inside the same run lock after the plan is ready. ``draft_dir`` keeps a paid
    outline and source index outside note_parts.
    """
    options = _outline_options(
        model=model,
        effort=effort,
        provider=provider,
        clerk_user_id=clerk_user_id,
        task_id=task_id,
        should_stop=should_stop,
        deadline=deadline,
    )
    with note_run(task_folder, options) as run:
        if index is None:
            index = build_source_index(task_folder)
        if texts is None:
            texts, aliases = load_source_texts_with_aliases(task_folder, aliases=aliases)
        elif aliases is None:
            aliases = pdf_hash_aliases(task_folder)
        inputs = chaptered_recipe.NoteInputs(
            index=index,
            texts=texts,
            aliases=aliases or {},
            language=language,
            lecture_name=lecture_name,
            topic=load_topic(task_folder),
            reuse=reuse,
            generation=begin_generation(task_folder, task_id, language, model, reuse=reuse) if resume else None,
            draft_dir=draft_dir,
            publish=save,
        )
        try:
            outline = run.execute(inputs, until="outline")
        except StepFailed:
            outline_failure(run)
            raise
        outcome = run.outcomes["outline"][0]
        plan = OutlinePlan(
            index,
            texts,
            outline,
            run.usage,
            outcome.reused,
            aliases=aliases,
            fallback=chaptered_recipe.outline_fallback(outcome, index),
            input_sha256=outcome.fingerprint,
            generation=inputs.generation,
        )
        if publish is not None:
            publish(plan)
        return plan


def chapter_results(
    outline: Outline, aliases: Mapping[str, str], run: RecipeRun, model: str
) -> list[ChapterResult]:
    outcomes = run.outcomes.get("chapters") or []
    return [
        chaptered_recipe.describe(writer.canonical_chapter(chapter, aliases), outcome, model)
        for chapter, outcome in zip(outline.chapters, outcomes, strict=True)
    ]


def stage_timings(run: RecipeRun, names: list[str] | None = None) -> list[StageTiming]:
    """Timings of the steps that ran, in execution order."""
    items = run.timings.items() if names is None else ((name, run.timings[name]) for name in names if name in run.timings)
    return [
        StageTiming(name=cast(StageName, name), started_at=started, ended_at=ended)
        for name, (started, ended) in items
    ]


def chapter_warnings(
    outline: Outline,
    results: list[ChapterResult],
    *,
    merge_report: Mapping[str, int],
    outline_reused: bool,
    reused_chapters: list[int],
) -> list[str]:
    """Manifest warnings about reused checkpoints, fallback sections, size limits and merging."""
    warnings: list[str] = []
    if outline_reused:
        warnings.append("outline: reused note_parts/outline.json (inputs unchanged)")
    if reused_chapters:
        warnings.append(f"chapters: reused checkpoints {sorted(reused_chapters)}")
    if failed := [result.chapter_id for result in results if result.status != "done"]:
        warnings.append(f"chapters: fallback sections for {failed}")
    by_id = {chapter.id: chapter for chapter in outline.chapters}
    if over := [result.chapter_id for result in results if result.chars > by_id[result.chapter_id].max_chars]:
        warnings.append(f"chapters: over max_chars {over}")
    warnings.append("merge: " + ", ".join(f"{key}={value}" for key, value in merge_report.items()))
    return warnings


def write_run_manifest(
    task_folder: str,
    *,
    results: list[ChapterResult],
    usage: Usage,
    render: RenderStats,
    stages: list[StageTiming],
    warnings: list[str],
    model: str,
    effort: str | None,
    language: str,
    concurrency: int,
    generation: str | None = None,
) -> RunManifest:
    """Write ``note_parts/run.json`` and log the run summary shared by every chaptered caller."""
    manifest = RunManifest(
        run_id=uuid.uuid4().hex[:12],
        generation=generation,
        mode="chaptered",
        task_folder=task_folder,
        models={"outline": model, "writer": model, "repair": model},
        effort=effort,
        language=language,
        concurrency=concurrency,
        stages=stages,
        chapters=results,
        usage=usage,
        render=render,
        warnings=warnings,
    )
    UniversalFileHandler.write_file(
        os.path.join(parts_dir(task_folder), "run.json"), manifest.model_dump_json(indent=2)
    )
    failed = [result.chapter_id for result in results if result.status != "done"]
    logger.info(
        f"[CHAPTERED] {len(results)} chapters, {len(failed)} fallback, "
        f"{sum(stage.seconds for stage in stages):.0f}s, ${usage.cost_usd:.2f}"
    )
    return manifest


class EventObserver(chaptered_recipe.NoteObserver):
    """Emit the chapter events, plus merge and repair stage events when ``stages`` is set."""

    def __init__(self, on_event: EventSink, *, stages: bool = True):
        self.on_event = on_event
        self.stages = stages

    def chapter_text(self, chapter: Chapter, text: str) -> None:
        self.on_event({"type": "chapter_text", "chapter_id": chapter.id, "text": text, "chars": len(text)})

    def chapter_done(self, chapter: Chapter, markdown: str, result: ChapterResult, reused: bool) -> None:
        self.on_event(
            {
                "type": "chapter_done",
                "chapter_id": chapter.id,
                "status": result.status,
                "chars": result.chars,
                "rewrite_rounds": result.rewrite_rounds,
                **({"reason": result.reason} if result.reason else {}),
            }
        )

    def stage(self, name: Literal["merge", "repair"]) -> None:
        if self.stages:
            self.on_event({"type": "stage", "stage": name})


def _execute_remaining(run: RecipeRun, inputs: chaptered_recipe.NoteInputs, outline: Outline):
    try:
        return run.execute(inputs, given={"outline": outline})
    except StepFailed:
        repair_outcomes = run.outcomes.get("repair") or []
        if repair_outcomes and isinstance(repair_outcomes[0].cause, BaseException):
            raise repair_outcomes[0].cause from None
        raise


def generate_chaptered_note(
    task_folder: str,
    model: str = "claude-opus-5-5",
    effort: str | None = "medium",
    concurrency: int = 4,
    *,
    language: str = "中文",
    lecture_name: str | None = None,
    clerk_user_id: str = "",
    provider: str | None = None,
    convert_images: bool = True,
    reuse: bool = True,
    retry_wait: float = 2.0,
    write_note: bool = True,
    on_event: EventSink | None = None,
    outline: Outline | None = None,
    should_stop: Callable[[], bool] | None = None,
    task_id: str | None = None,
    plan: OutlinePlan | None = None,
) -> tuple[str, RunManifest]:
    """Generate the chaptered note of ``task_folder``; returns the final markdown and its ``RunManifest``.

    ``provider`` and ``model`` select the gateway Endpoint of every call; chapters and repair need its
    tool loop. ``outline`` is a reviewed outline to save as ``note_parts/outline.json``; ``plan`` is an
    outline the caller already produced and saved, for example from an external Agent source.
    ``reuse=False`` asks for a fresh generation, while an unfinished generation keeps reusable
    checkpoints. ``should_stop`` stops the run and kills running chapter agents. ``write_note=False``
    leaves ``note.md`` to the caller. Raises ``RuntimeError`` when every chapter ended as a fallback.
    """
    observer: chaptered_recipe.NoteObserver = EventObserver(on_event) if on_event else chaptered_recipe.NoteObserver()
    options = RunOptions(
        model=model,
        effort=effort,
        endpoint=provider,
        clerk_user_id=clerk_user_id or "",
        task_id=task_id,
        concurrency=concurrency,
        retry_wait=retry_wait,
        should_stop=should_stop or (lambda: False),
    )
    with note_run(task_folder, options) as run:
        run.agent_env()
        generation = plan.generation if plan is not None else None
        if generation is None:
            generation = begin_generation(task_folder, task_id, language, model, reuse=reuse)
        warnings: list[str] = []
        started = time.time()
        if outline is not None:
            plan = plan_reviewed_outline(
                task_folder,
                outline,
                model=model,
                language=language,
                effort=effort,
                lecture_name=lecture_name,
                provider=provider,
                generation=generation,
            )
            save_outline_plan(task_folder, plan)
            warnings.append("outline: reviewed by the user")
        if plan is not None:
            index, texts, aliases = plan.index, plan.texts, plan.aliases
        else:
            index = build_source_index(task_folder)
            texts, aliases = load_source_texts_with_aliases(task_folder)
        inputs = chaptered_recipe.NoteInputs(
            index=index,
            texts=texts,
            aliases=aliases or {},
            language=language,
            lecture_name=lecture_name,
            topic=load_topic(task_folder),
            reuse=reuse,
            generation=generation,
            convert_images=convert_images,
            observer=observer,
        )
        if plan is not None:
            clean_outline, outline_reused = plan.outline, plan.reused
            run.usage += plan.usage
            run.timings["outline"] = (started, time.time())
        else:
            try:
                clean_outline = run.execute(inputs, until="outline")
            except StepFailed:
                outline_failure(run)
                raise
            outline_reused = run.outcomes["outline"][0].reused
        prune_chapter_parts(task_folder, keep=len(clean_outline.chapters))
        if on_event:
            on_event(outline_event(clean_outline))
        repaired = _execute_remaining(run, inputs, clean_outline)

        outcomes = run.outcomes.get("chapters") or []
        results = chapter_results(clean_outline, inputs.aliases, run, run.options.model or model)
        reused = sorted(chapter.id for chapter, outcome in zip(clean_outline.chapters, outcomes, strict=True) if outcome.reused)
        warnings.extend(
            chapter_warnings(
                clean_outline,
                results,
                merge_report=inputs.merge_report,
                outline_reused=outline_reused,
                reused_chapters=reused,
            )
        )
        stages = stage_timings(run)
        if write_note:
            from app.notes import note_store

            note_store.save_note_in_folder(
                task_folder, repaired.markdown, source="generate", file_name="note.md", language=language
            )
            finish_generation(task_folder, generation.id, task_id)
        manifest = write_run_manifest(
            task_folder,
            results=results,
            usage=run.usage,
            render=repaired.stats,
            stages=stages,
            warnings=warnings,
            model=model,
            effort=effort,
            language=language,
            concurrency=concurrency,
            generation=generation.id,
        )
        return repaired.markdown, manifest


def finish_chaptered_note(
    task_folder: str,
    outline: Outline,
    *,
    results: list[ChapterResult],
    usage: Usage,
    render: RenderStats,
    stages: list[StageTiming],
    merge_report: Mapping[str, int],
    model: str,
    effort: str | None,
    language: str,
    concurrency: int,
    reused_chapters: list[int],
) -> RunManifest:
    """Persist ``run.json`` for a stepwise merge and repair run."""
    return write_run_manifest(
        task_folder,
        results=results,
        usage=usage,
        render=render,
        stages=stages,
        warnings=chapter_warnings(
            outline,
            results,
            merge_report=merge_report,
            outline_reused=False,
            reused_chapters=reused_chapters,
        ),
        model=model,
        effort=effort,
        language=language,
        concurrency=concurrency,
    )
