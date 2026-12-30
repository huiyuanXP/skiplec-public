"""Enrich the locked note snapshot with its sources and record the result."""

import os
import re
from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Literal

from pydantic import BaseModel

from app.kernel.artifacts import write_context
from app.kernel.operations import OperationError
from app.kernel.recipe_runner import RecipeRun
from app.llm.usage import Usage
from app.note_generation.chaptered.models import Outline, TranscriptSegment
from app.note_generation.chaptered.regenerate import normalize_title, saved_language
from app.note_generation.enrichment.recipe import ChapterEnrichment, EnrichmentFailed, RecipeInputs, section
from app.note_generation.enrichment.sections import NoteChapter, split_note
from app.note_generation.step_inputs import NoteSources, load_note_sources, load_outline_head
from app.notes import note_store
from app.shared.logger import get_logger
from app.shared.path_helper import UniversalFileHandler

logger = get_logger(__name__)

_CJK = re.compile(r"[一-鿿]")


class TranscriptMissing(LookupError):
    """Attach a recording with a usable transcript first."""


class NoteMissing(LookupError):
    """The task has no note to enrich."""


class EnrichManifest(BaseModel):
    job_id: str
    status: Literal["completed", "failed"]
    started_at: str
    finished_at: str | None = None
    model: str
    effort: str | None = None
    language: str
    note_file: str
    recording_files: list[str] = []
    transcript_file: str = ""
    transcript_sha256: str = ""
    alignment_fallback: bool = False
    chapters: list[ChapterEnrichment] = []
    extra: ChapterEnrichment | None = None
    usage: Usage = Usage()
    error: str | None = None


@dataclass
class EnrichResult:
    markdown: str
    manifest: EnrichManifest


def parts_dir(task_folder: str) -> str:
    return os.path.join(task_folder, "note_parts")


def manifest_path(task_folder: str) -> str:
    return os.path.join(parts_dir(task_folder), "enrich.json")


def write_manifest(task_folder: str, manifest: EnrichManifest) -> bool:
    """Record the run manifest; a failed write keeps the saved note result."""
    if UniversalFileHandler.write_file(manifest_path(task_folder), manifest.model_dump_json(indent=2)):
        return True
    logger.warning(f"[ENRICH] Could not record the enrichment manifest of {task_folder}")
    return False


@dataclass(frozen=True)
class EnrichInputs:
    segments: list[TranscriptSegment]
    transcript_sha256: str
    transcript_file: str
    texts: dict[str, str]
    outline: Outline | None


def load_enrich_sources(task_folder: str, *, register: bool) -> NoteSources:
    try:
        sources = load_note_sources(task_folder, register=register)
    except OperationError as exc:
        if exc.code != "conflict":
            raise
        raise TranscriptMissing(task_folder) from exc
    if not sources.transcript:
        raise TranscriptMissing(task_folder)
    return sources


def load_enrich_inputs(task_folder: str) -> EnrichInputs:
    """Use the same transcript version for the model and the completed-run fingerprint."""
    # Legacy registration and schema migrations belong to the baseline for undo.
    with write_context(note_store._baseline_context()):
        sources = load_enrich_sources(task_folder, register=True)
        outline: Outline | None
        try:
            outline, _ = load_outline_head(task_folder)
        except OperationError as exc:
            if exc.code != "conflict":
                raise
            outline = None
    return EnrichInputs(
        segments=sources.transcript,
        transcript_sha256=sources.transcript_sha256,
        transcript_file=f"transcription.{sources.transcript_format}",
        texts=sources.texts,
        outline=outline,
    )


def note_language(task_folder: str, markdown: str) -> str:
    """The language recorded by chaptered generation, else 中文 when the note is mostly Chinese."""
    if UniversalFileHandler.read_current_file(os.path.join(parts_dir(task_folder), "run.json")):
        return saved_language(task_folder)
    letters = sum(ch.isalpha() for ch in markdown) or 1
    return "中文" if len(_CJK.findall(markdown)) / letters > 0.1 else "English"


def extra_title(language: str) -> str:
    return "课堂补充" if "中" in language or language.lower().startswith("zh") else "Lecture Extras"


def _outline_by_chapter(
    outline: Outline | None, chapters: list[NoteChapter]
) -> tuple[dict[int, str], dict[int, list[str]]]:
    """Outline summaries and slide keys per H2 index, matched by title, else by position."""
    if outline is None:
        return {}, {}
    by_title = {normalize_title(c.title): c for c in outline.chapters}
    summaries, slides = {}, {}
    for chapter in chapters:
        match = by_title.get(normalize_title(chapter.title))
        if match is None and len(outline.chapters) == len(chapters):
            match = outline.chapters[chapter.index - 1]
        if match is not None:
            summaries[chapter.index] = match.summary
            slides[chapter.index] = match.slide_keys
    return summaries, slides


def _lecture_title(head: str, fallback: str) -> str:
    h1 = next((line[2:].strip() for line in head.splitlines() if line.startswith("# ")), "")
    return h1 or fallback


def enrichment_progress(step: str, done: int, total: int) -> tuple[str, int]:
    if step == "starting":
        return "starting", 1
    if step == "backing_up":
        return "backing_up", 5
    if step == "align":
        return "aligning", 10
    if step == "chapters":
        return "enriching", 20 + 65 * done // max(1, total)
    if step == "extra":
        return "enriching", 85
    if step == "assemble":
        return ("saving", 95) if done else ("assembling", 90)
    raise ValueError(f"Unknown enrichment step: {step}")


def _record_sections(run: RecipeRun, manifest: EnrichManifest) -> None:
    if not run.outcomes.get("align") or run.outcomes["align"][0].status == "failed":
        return
    inputs: RecipeInputs = run.inputs
    alignment = run.value("align")
    manifest.alignment_fallback = alignment.fallback
    if "chapters" in run.outcomes:
        manifest.chapters = [
            section(inputs, alignment, chapter).describe(result)
            for chapter, result in zip(inputs.sections.chapters, run.outcomes["chapters"], strict=True)
        ]
    if extra := run.outcomes.get("extra"):
        if extra[0].status != "skipped":
            manifest.extra = section(inputs, alignment, inputs.extra).describe(extra[0])


def record_original(run: RecipeRun, note_file: str, original: str, *, now: datetime | None = None) -> None:
    """Record the original note as the note.final checkpoint before model work."""
    run.options.on_progress("backing_up", 0, 1)
    checkpoint_id = note_store.ensure_note_checkpoint_in_folder(
        run.folder, note_file, original, source="enrichment", now=now or datetime.now(timezone.utc)
    )
    if checkpoint_id is None:
        raise EnrichmentFailed("Could not record the note checkpoint before enrichment")


def enrich_note(
    run: RecipeRun,
    note_file: str,
    *,
    original: str,
    inputs: EnrichInputs,
    save_note: Callable[[str], None],
    recording_files: list[str] | None = None,
    language: str | None = None,
    now: datetime | None = None,
    before_save: Callable[[str, EnrichManifest], None] | None = None,
    checkpoint: bool = True,
) -> EnrichResult:
    """Enrich the locked snapshot of the original and save only a verified note."""
    started = now or datetime.now(timezone.utc)
    folder, options = run.folder, run.options
    manifest = EnrichManifest(
        job_id=options.task_id or "",
        status="failed",
        started_at=started.isoformat(),
        model=options.model,
        effort=options.effort,
        language=language or "",
        note_file=note_file,
        recording_files=recording_files or [],
        transcript_file=inputs.transcript_file,
        transcript_sha256=inputs.transcript_sha256,
    )

    def complete() -> None:
        manifest.status = "completed"
        manifest.error = None
        manifest.usage = run.usage
        manifest.finished_at = datetime.now(timezone.utc).isoformat()
        _record_sections(run, manifest)

    def finish(error: str | None = None) -> None:
        if error is not None:
            manifest.status = "failed"
            manifest.error = error
            manifest.usage = run.usage
            manifest.finished_at = datetime.now(timezone.utc).isoformat()
            _record_sections(run, manifest)
        write_manifest(folder, manifest)

    try:
        if checkpoint:
            record_original(run, note_file, original, now=started)

        manifest.language = language or note_language(folder, original)
        sections = split_note(original)
        summaries, outline_slides = _outline_by_chapter(inputs.outline, sections.chapters)
        title = extra_title(manifest.language)
        markdown = run.execute(
            RecipeInputs(
                original=original,
                sections=sections,
                extra=NoteChapter(index=0, heading=f"## {title}", title=title, text=""),
                lecture_title=_lecture_title(sections.head, os.path.basename(folder.rstrip("/"))),
                language=manifest.language,
                summaries=summaries,
                outline_slides=outline_slides,
                texts=inputs.texts,
                segments=inputs.segments,
                cache_dir=os.path.join(parts_dir(folder), "enrich"),
            )
        )
        complete()
        if before_save is not None:
            before_save(markdown, manifest)
        save_note(markdown)
    except Exception as exc:
        finish(str(exc)[:500])
        if isinstance(exc, EnrichmentFailed):
            raise
        raise EnrichmentFailed(str(exc)) from exc

    finish()
    enriched = sum(1 for m in manifest.chapters if m.status == "enriched")
    logger.info(
        f"[ENRICH] {folder}: {enriched}/{len(manifest.chapters)} chapters enriched, "
        f"extra={'yes' if manifest.extra and manifest.extra.status == 'enriched' else 'no'}, "
        f"${run.usage.cost_usd:.2f}"
    )
    return EnrichResult(markdown=markdown, manifest=manifest)
