"""The recommended recipe for enriching a note with its recording."""

import hashlib
import json
import os
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

import poml
from pydantic import BaseModel

from app.kernel.recipe_runner import Outcome, RecipeRun, ReplyRejected, StepCall
from app.kernel.recipes import Budget, Goal, Recipe, Step, register_goal, register_recipe
from app.llm.usage import Usage
from app.note_generation.chaptered.models import TranscriptSegment
from app.note_generation.enrichment.align import (
    Alignment,
    AlignmentDraft,
    Span,
    build_align_messages,
    proportional_alignment,
    repair_alignment,
    segments_in,
    transcript_lines,
)
from app.note_generation.enrichment.sections import (
    NoteChapter,
    NoteSections,
    assemble_note,
    cited_slide_keys,
    clean_reply,
    missing_protected,
    problems,
)
from app.note_generation.poml_templates import get_poml_prompt_path
from app.shared.path_helper import UniversalFileHandler


class EnrichmentFailed(RuntimeError):
    """The note could not be enriched or saved."""


@dataclass(frozen=True)
class RecipeInputs:
    original: str
    sections: NoteSections
    extra: NoteChapter
    lecture_title: str
    language: str
    summaries: dict[int, str]
    outline_slides: dict[int, list[str]]
    texts: dict[str, str]
    segments: list[TranscriptSegment]
    cache_dir: str


@dataclass(frozen=True)
class AlignmentCheckpoint:
    path: str

    def load(self, fingerprint: str) -> Outcome | None:
        def accept(contents: list[str]) -> Outcome | None:
            try:
                saved = json.loads(contents[0])
                if not isinstance(saved, dict) or saved.get("input_sha256") != fingerprint:
                    return None
                alignment = Alignment.model_validate(saved["alignment"])
            except (ValueError, KeyError):
                return None
            return Outcome(
                "align", value=alignment, status="fallback" if alignment.fallback else "done", fingerprint=fingerprint
            )

        return UniversalFileHandler.load_checkpoint((self.path,), accept)

    def save(self, outcome: Outcome) -> None:
        data = {"input_sha256": outcome.fingerprint, "alignment": outcome.value.model_dump(mode="json")}
        UniversalFileHandler.write_checkpoint(self.path, json.dumps(data))


def _align(run: RecipeRun) -> list[StepCall]:
    inputs: RecipeInputs = run.inputs
    chapters = inputs.sections.chapters
    duration = max(s.end for s in inputs.segments)
    messages = build_align_messages(
        chapters,
        inputs.summaries,
        inputs.segments,
        lecture_title=inputs.lecture_title,
        language=inputs.language,
        duration_sec=duration,
    )
    # The order of keys is part of the align.json fingerprint.
    payload = {"messages": messages, "model": run.options.model, "effort": run.options.effort}
    fingerprint = hashlib.sha256(json.dumps(payload, ensure_ascii=False).encode("utf-8")).hexdigest()
    return [
        StepCall(
            key="align",
            label="Alignment",
            messages=messages,
            accept=lambda draft: repair_alignment(draft, [c.index for c in chapters], duration),
            fallback=lambda: proportional_alignment(chapters, duration),
            checkpoint=AlignmentCheckpoint(os.path.join(inputs.cache_dir, "align.json")),
            fingerprint=fingerprint,
        )
    ]


EnrichStatus = Literal["enriched", "kept", "unchanged"]


class ChapterEnrichment(BaseModel):
    index: int  # 1-based H2 order; 0 for the extra section
    title: str
    status: EnrichStatus
    ranges: list[Span] = []
    segments: int = 0  # transcript segments the writer received
    chars_before: int = 0
    chars_after: int = 0
    attempts: int = 0
    input_sha256: str = ""
    usage: Usage = Usage()
    error: str | None = None
    provider_error: bool = False  # kept because the model could not be reached; not checkpointed


_STATUS: dict[str, EnrichStatus] = {"done": "enriched", "fallback": "kept", "skipped": "unchanged", "failed": "kept"}


@dataclass(frozen=True)
class ChapterCheckpoint:
    base: str
    chapter: NoteChapter
    ranges: list[Span]
    segments: list[TranscriptSegment]

    def describe(self, outcome: Outcome) -> ChapterEnrichment:
        return ChapterEnrichment(
            index=self.chapter.index,
            title=self.chapter.title,
            status=_STATUS[outcome.status],
            ranges=self.ranges,
            segments=len(self.segments),
            chars_before=len(self.chapter.text),
            chars_after=len(self.chapter.text if outcome.status == "failed" else outcome.value),
            attempts=outcome.attempts,
            input_sha256=outcome.fingerprint,
            usage=outcome.usage,
            error=outcome.error[:500] if outcome.error else None,
            provider_error=outcome.status == "failed",
        )

    def load(self, fingerprint: str) -> Outcome | None:
        def accept(markdown: str, raw: dict) -> Outcome | None:
            try:
                meta = ChapterEnrichment.model_validate(raw)
            except ValueError:
                return None
            if meta.input_sha256 != fingerprint or meta.provider_error:
                return None
            return Outcome(
                key=os.path.basename(self.base),
                label=meta.title,
                value=markdown,
                status="done" if meta.status == "enriched" else "fallback",
                attempts=meta.attempts,
                usage=meta.usage,
                error=meta.error,
                fingerprint=fingerprint,
            )

        return UniversalFileHandler.load_checkpoint_pair(f"{self.base}.md", f"{self.base}.meta.json", accept)

    def save(self, outcome: Outcome) -> None:
        if outcome.value:
            meta = self.describe(outcome).model_dump(mode="json")
            UniversalFileHandler.write_checkpoints(
                UniversalFileHandler.checkpoint_pair(f"{self.base}.md", outcome.value, f"{self.base}.meta.json", meta)
            )


def section(inputs: RecipeInputs, alignment: Alignment, chapter: NoteChapter) -> ChapterCheckpoint:
    key = f"ch_{chapter.index:02d}" if chapter.index else "extra"
    ranges = alignment.chapters.get(chapter.index, []) if chapter.index else alignment.extra
    return ChapterCheckpoint(os.path.join(inputs.cache_dir, key), chapter, ranges, segments_in(inputs.segments, ranges))


def _write(inputs: RecipeInputs, part: ChapterCheckpoint) -> StepCall | Outcome:
    chapter = part.chapter
    key = os.path.basename(part.base)
    if not part.segments:
        return Outcome(key, chapter.title, value=chapter.text, status="skipped")
    context = {
        "lecture_title": inputs.lecture_title,
        "language": inputs.language,
        "transcript_text": transcript_lines(part.segments),
    }
    if chapter.index:
        template = "enrich_chapter.poml"
        keys = [*inputs.outline_slides.get(chapter.index, []), *cited_slide_keys(chapter.text)]
        slides = {k: inputs.texts[k] for k in keys if k in inputs.texts}
        context.update(
            chapter_heading=chapter.heading,
            chapter_text=chapter.text.strip(),
            slides_json=json.dumps(slides, ensure_ascii=False) if slides else "",
        )
    else:
        template = "enrich_extra.poml"
        context.update(
            section_heading=chapter.heading,
            chapter_titles="\n".join(f"- {c.title}" for c in inputs.sections.chapters if c.title),
        )

    def accept(reply: str) -> str:
        text = clean_reply(reply, chapter.heading)
        if found := problems(chapter.text, text):
            raise ReplyRejected("; ".join(found))
        return text.rstrip() + "\n\n"

    return StepCall(
        key=key,
        label=chapter.title,
        messages=poml.poml(get_poml_prompt_path(template), context, format="openai_chat")["messages"],
        accept=accept,
        fallback=lambda: chapter.text,
        checkpoint=part,
    )


def _chapters(run: RecipeRun) -> list[StepCall | Outcome]:
    inputs: RecipeInputs = run.inputs
    alignment = run.value("align")
    return [_write(inputs, section(inputs, alignment, chapter)) for chapter in inputs.sections.chapters]


def _extra(run: RecipeRun) -> list[StepCall | Outcome]:
    inputs: RecipeInputs = run.inputs
    return [_write(inputs, section(inputs, run.value("align"), inputs.extra))]


def _assemble(run: RecipeRun) -> str:
    inputs: RecipeInputs = run.inputs
    if (alignment := run.outcomes["align"][0]).status == "failed":
        raise EnrichmentFailed(f"Enrichment model error: {alignment.error}")
    results = [*run.outcomes["chapters"], *run.outcomes["extra"]]
    failed = [result for result in results if result.status == "failed"]
    if failed:
        unreachable = [result.label or "extra" for result in failed]
        detail = next((result.error for result in failed if result.error), "")
        message = (
            f"The model provider failed for {len(unreachable)} section(s) ({', '.join(unreachable[:5])}); "
            "the note was left unchanged. Run enrichment again to retry them."
        )
        raise EnrichmentFailed(f"{message} {detail}" if detail else message)
    chapter_texts = run.values("chapters")
    extra = run.value("extra")
    if extra.strip():
        if chapter_texts and not chapter_texts[-1].endswith("\n\n"):
            chapter_texts[-1] = chapter_texts[-1].rstrip("\n") + "\n\n"
        chapter_texts.append(extra)
    markdown = assemble_note(inputs.sections.head, chapter_texts).rstrip("\n") + "\n"
    if lost := missing_protected(inputs.original, markdown):
        raise EnrichmentFailed(f"Enriched note lost {len(lost)} citation(s)/image(s): {', '.join(lost[:10])}")
    return markdown


def _prompt(filename: str) -> str:
    return Path(get_poml_prompt_path(filename)).read_text(encoding="utf-8")


RECIPE = register_recipe(
    Recipe(
        name="note.enrich",
        description="Align a lecture transcript to an existing note and insert the lecturer's additions.",
        purpose="note_generation",
        steps=(
            Step(
                name="align",
                description="Match transcript time ranges to chapters and identify extra material.",
                prompt=_prompt("enrich_align.poml"),
                inputs=("note.final", "recording.transcript", "note.outline"),
                produces="note.enrich.alignment",
                tools=("source.transcript", "artifact.get"),
                output=AlignmentDraft,
                attempts=2,
                max_tokens=8_000,
                plan=_align,
            ),
            Step(
                name="chapters",
                description="Add timestamped explanations to each chapter while keeping its original content.",
                prompt=_prompt("enrich_chapter.poml"),
                inputs=(
                    "note.final",
                    "recording.transcript",
                    "slides.page_analysis",
                    "note.outline",
                    "note.enrich.alignment",
                ),
                produces="note.enrich.chapter",
                tools=("source.transcript", "artifact.get", "source.page_text"),
                per="chapter",
                plan=_chapters,
            ),
            Step(
                name="extra",
                description="Write the closing section for useful speech outside the chapters.",
                prompt=_prompt("enrich_extra.poml"),
                inputs=("note.final", "recording.transcript", "note.enrich.alignment"),
                produces="note.enrich.extra",
                tools=("source.transcript", "artifact.get"),
                plan=_extra,
            ),
            Step(
                name="assemble",
                description="Assemble and verify the enriched Markdown note.",
                prompt=(
                    "Keep the original preamble, merge the chapters in order and append the extra section if present. "
                    "Check every citation and image against the original note. Run artifact.validate on the complete "
                    "note and resolve any issues before calling artifact.submit."
                ),
                inputs=("note.final", "note.enrich.chapter", "note.enrich.extra"),
                produces="note.final",
                tools=("artifact.get", "artifact.validate", "artifact.submit"),
                compute=_assemble,
            ),
        ),
    )
)

GOAL = register_goal(
    Goal(
        name=RECIPE.name,
        description="Enrich a note with timestamped lecture material while preserving its content, citations and images.",
        target="note.final",
        sources=("note.final", "recording.transcript", "slides.page_analysis", "note.outline"),
        budget=Budget(tokens=1_000_000, minutes=60, submissions=5),
        recipe=RECIPE.name,
    )
)
