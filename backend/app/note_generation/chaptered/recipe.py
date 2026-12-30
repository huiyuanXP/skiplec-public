"""The ``note.generate`` recipe: outline, parallel chapters, merge and render repair.

The runner owns locking, parallelism, retries, cancellation, deadlines, paid de-duplication and
usage. This module owns the domain inputs, checkpoints, prompts and pure result types; the
existing checkpoint files and fingerprints stay compatible with the saved note parts.
"""

from __future__ import annotations

import hashlib
import json
import os
import tempfile
import time
import uuid
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from functools import partial
from typing import Any, Literal, TypeVar

from app.document_parsing.task_service import TaskStatus, TaskType, task_manager
from app.gateway.errors import BillingBlockedError
from app.kernel.artifacts import (
    Artifact,
    artifact_ref,
    best_effort_record,
    get_artifact_store,
    record_json_artifact,
    stale_artifacts,
    workspace_for_task_folder,
)
from app.kernel.pending_outputs import Output, register_outputs, settle_outputs
from app.kernel.projection_locks import folder_projection_lock
from app.kernel.recipe_runner import (
    AgentTools,
    CallFailed,
    Outcome,
    RecipeRun,
    StepCall,
    StepWork,
    call_fingerprint,
)
from app.kernel.recipes import Budget, Goal, Recipe, Step, register_goal, register_recipe
from app.llm.model_source import agent_provider_id
from app.note_generation.chaptered import writer
from app.note_generation.chaptered.merge import finalize_note, merge_chapter, merge_chapters
from app.note_generation.chaptered.models import (
    Chapter,
    ChapterResult,
    Generation,
    Outline,
    OutlineFallback,
    RenderStats,
    SourceIndex,
)
from app.note_generation.chaptered.outline import (
    OutlineDraft,
    build_outline_messages,
    deterministic_outline,
    outline_has_usable_chapters,
    repair_outline_with_report,
    slice_for_chapter,
)
from app.note_generation.chaptered.render_check import (
    MAX_ROUNDS,
    REPAIR_SYSTEM,
    CitationSources,
    RepairProgress,
    ask_round,
    load_citation_sources,
    persist_repair_state,
    repair_with_ask,
)
from app.note_generation.chaptered.source_index import normalize_citation_keys
from app.note_generation.poml_templates import get_poml_prompt_path
from app.shared.logger import get_logger
from app.shared.path_helper import UniversalFileHandler

logger = get_logger(__name__)
T = TypeVar("T")

GENERATION_MARKER = "generation.json"
OUTLINE_NO_USABLE = "the outline has no usable chapters"
MERGE_PROMPT = "Merge the chapter markdown in outline order into the final note."
REPAIR_FINAL_BASE = "final"


class _Unset:
    __slots__ = ()


UNSET = _Unset()


@dataclass
class NoteInputs:
    index: SourceIndex
    texts: dict[str, str]
    aliases: Mapping[str, str]
    language: str
    lecture_name: str | None = None
    topic: str | None = None
    reuse: bool = False
    # Whole-note runs and single-section drafts have independent lifetimes.
    generation: Generation | None = None
    draft_dir: str | None = None
    draft_reuse: Reuse = field(default_factory=lambda: Reuse())
    publish: bool = True
    kept: Mapping[int, tuple[str, ChapterResult]] = field(default_factory=dict)
    strict: bool = False
    section: int | None = None
    convert_images: bool = True
    repair: RepairScope | None = field(default_factory=lambda: RepairScope())
    # None skips citation checks; UNSET reads the task's citation sources.
    sources: CitationSources | None | _Unset = UNSET
    observer: NoteObserver = field(default_factory=lambda: NoteObserver())
    merge_report: dict[str, int] = field(default_factory=dict)


@dataclass(frozen=True)
class WrittenChapter:
    markdown: str
    rewrite_rounds: int = 0
    loaded_from: Literal["draft", "parts"] | None = None


@dataclass(frozen=True)
class RepairedNote:
    markdown: str
    stats: RenderStats


class NoteObserver:
    """Caller hooks for chapter snapshots and finishing events. Methods may run on worker threads."""

    def chapter_text(self, chapter: Chapter, text: str) -> None:
        return None

    def chapter_done(self, chapter: Chapter, markdown: str, result: ChapterResult, reused: bool) -> None:
        return None

    def stage(self, name: Literal["merge", "repair"]) -> None:
        return None


class _ChapterStream:
    """Throttled ``chapter_text`` snapshots of one chapter, then its final snapshot and ``chapter_done``."""

    def __init__(self, chapter: Chapter, observer: NoteObserver):
        self.chapter = chapter
        self.observer = observer
        self.last_at = float("-inf")

    def draft(self, event: dict[str, Any]) -> None:
        text = event.get("text")
        if event.get("event") != "draft" or not isinstance(text, str) or not text.lstrip().startswith("## "):
            return
        now = time.monotonic()
        if now - self.last_at < writer.CHAPTER_TEXT_INTERVAL_S:
            return
        self.last_at = now
        self.observer.chapter_text(self.chapter, text)

    def finish(self, markdown: str, result: ChapterResult, reused: bool) -> None:
        self.observer.chapter_text(self.chapter, markdown)
        self.observer.chapter_done(self.chapter, markdown, result, reused)


class ChaptersFailed(RuntimeError):
    """One or more chapters failed and the caller asked for strict chapters."""

    def __init__(self, failures: list[Outcome], *, all_failed: bool = False):
        self.failures = list(failures)
        first = failures[0].error if failures else ""
        prefix = "Every chapter failed" if all_failed else "Chapter generation failed"
        super().__init__(f"{prefix}; first error: {first}")


# --- outline persistence -----------------------------------------------------------------


def outline_lecture_name(task_folder: str, lecture_name: str | None) -> str:
    return lecture_name or os.path.basename(task_folder.rstrip("/"))


def outline_input_sha256(
    index: SourceIndex,
    model: str,
    effort: str | None,
    language: str,
    lecture_name: str | None,
    provider: str | None = None,
    topic: str | None = None,
) -> str:
    """Hash of everything the outline depends on; the task folder path is excluded so copies match."""
    payload = {
        "sources": index.model_dump(mode="json", exclude={"task_folder"}),
        "model": model,
        "effort": effort,
        "language": language,
        "lecture_name": lecture_name,
        "agent_provider": agent_provider_id(provider),
    }
    if topic:
        payload["topic"] = topic
    return hashlib.sha256(json.dumps(payload, ensure_ascii=False, sort_keys=True).encode("utf-8")).hexdigest()


@dataclass(frozen=True)
class Reuse:
    unrestricted: bool = True
    generation: Generation | None = None

    @property
    def enabled(self) -> bool:
        return self.unrestricted or bool(self.generation and self.generation.resumed)

    @property
    def generation_id(self) -> str | None:
        return self.generation.id if self.generation else None

    def matches(self, meta: dict, fingerprint: str) -> bool:
        return self.enabled and meta.get("input_sha256") == fingerprint and (
            self.unrestricted or meta.get("generation") == self.generation_id
        )

    def load(
        self,
        body_path: str,
        meta_path: str,
        fingerprint: str,
        accept: Callable[[str, dict], T | None],
        *,
        legacy_fingerprints: tuple[str, ...] = (),
    ) -> T | None:
        if not self.enabled:
            return None

        def checked(body: str, meta: dict) -> T | None:
            if self.matches(meta, fingerprint) or any(self.matches(meta, old) for old in legacy_fingerprints):
                return accept(body, meta)
            return None

        return UniversalFileHandler.load_checkpoint_pair(body_path, meta_path, checked)


def _saved_outline(
    folder: str,
    input_sha: str,
    *,
    allow_fallback: bool = False,
    reuse: Reuse = Reuse(),
    legacy_fingerprints: tuple[str, ...] = (),
) -> tuple[Outline, OutlineFallback | None] | None:
    def accept(saved: str, meta: dict) -> tuple[Outline, OutlineFallback | None] | None:
        raw_fallback = meta.get("fallback")
        fallback = None
        if raw_fallback:
            if not allow_fallback:
                return None
            try:
                fallback = OutlineFallback.model_validate(raw_fallback)
            except ValueError:
                return None
        try:
            return Outline.model_validate_json(saved), fallback
        except ValueError:
            return None

    return reuse.load(
        os.path.join(folder, "outline.json"), os.path.join(folder, "outline.meta.json"), input_sha, accept,
        legacy_fingerprints=legacy_fingerprints,
    )


def _outline_checkpoint_files(
    folder: str,
    index: SourceIndex,
    outline: Outline,
    input_sha: str,
    fallback: OutlineFallback | None = None,
    generation: str | None = None,
) -> dict[str, str]:
    meta: dict[str, Any] = {"input_sha256": input_sha, "fallback": fallback.model_dump(mode="json") if fallback else None}
    if generation:
        meta["generation"] = generation
    return {
        os.path.join(folder, "source_index.json"): index.model_dump_json(indent=2),
        **UniversalFileHandler.checkpoint_pair(
            os.path.join(folder, "outline.json"),
            outline.model_dump_json(indent=2),
            os.path.join(folder, "outline.meta.json"),
            meta,
        ),
    }


def _record_outline_artifacts(
    task_folder: str,
    index: SourceIndex,
    outline: Outline,
    input_sha: str,
    lineage: dict | None = None,
) -> Artifact | None:
    index_data = index.model_dump(mode="json")
    outline_data = outline.model_dump(mode="json")
    if lineage is None:
        sources = (
            ("slides.page_analysis", "*"),
            ("recording.page_analysis", "*"),
            ("recording.transcript", "*"),
        )
        _, saved = register_outputs(
            task_folder,
            Output(
                "note.source_index",
                "source_index",
                index_data,
                producer="recipe:notegen",
                inputs=sources,
                params_hash=input_sha,
            ),
            Output(
                "note.outline",
                "outline",
                outline_data,
                producer="recipe:notegen",
                inputs=(("note.source_index", "source_index"), *sources),
                params_hash=input_sha,
            ),
        )
        if saved is None:
            best_effort_record(
                "note.outline", lambda: settle_outputs(task_folder, "note.outline"), task_folder=task_folder
            )
        return saved
    source = record_json_artifact(
        task_folder,
        "note.source_index",
        "source_index",
        index_data,
        producer="recipe:notegen",
        input_lineage=lineage,
        params_hash=input_sha,
    )
    return record_json_artifact(
        task_folder,
        "note.outline",
        "outline",
        outline_data,
        producer="recipe:notegen",
        input_lineage={**lineage, "inputs": [*lineage.get("inputs", []), artifact_ref(source)]},
        params_hash=input_sha,
    )


def save_outline(
    task_folder: str,
    index: SourceIndex,
    outline: Outline,
    input_sha: str,
    fallback: OutlineFallback | None = None,
    *,
    generation: str | None = None,
    lineage: dict | None = None,
    reuse_head: Artifact | None = None,
) -> Artifact | None:
    """Write the outline parts and register them, reusing the current head when asked."""
    parts = writer.parts_dir(task_folder)
    files = _outline_checkpoint_files(parts, index, outline, input_sha, fallback, generation)
    if reuse_head is not None:
        UniversalFileHandler.write_checkpoints(files)
        return reuse_head
    if lineage is not None:
        store = get_artifact_store()
        workspace = workspace_for_task_folder(task_folder)
        previous_index = store.head(workspace, "note.source_index", "source_index")
        previous_outline = store.head(workspace, "note.outline", "outline")
        saved = _record_outline_artifacts(task_folder, index, outline, input_sha, lineage)
        writer.write_registered_parts(task_folder, files, previous_index, previous_outline)
        return saved
    UniversalFileHandler.write_checkpoints(files)
    return _record_outline_artifacts(task_folder, index, outline, input_sha)


def _refresh_outline_artifacts(
    task_folder: str, index: SourceIndex, outline: Outline, input_sha: str
) -> None:
    try:
        # A storage failure can leave a complete checkpoint ahead of both registrations.
        store = get_artifact_store()
        workspace = workspace_for_task_folder(task_folder)
        head = store.head(workspace, "note.outline", "outline")
        refresh = (
            head is None
            or head.params_hash != input_sha
            or store.read_json(head, migrate=False) != outline.model_dump(mode="json")
            or bool(stale_artifacts(task_folder, "note.outline", "note.source_index"))
        )
    except Exception:
        logger.warning("Could not read stale outline artifacts for %s", task_folder, exc_info=True)
        refresh = False
    if refresh:
        _record_outline_artifacts(task_folder, index, outline, input_sha)


def outline_fallback(outcome: Outcome, index: SourceIndex) -> OutlineFallback | None:
    if outcome.status != "fallback":
        return None
    reason: Literal["invalid_reply", "no_usable_chapters"] = (
        "no_usable_chapters" if outcome.error == OUTLINE_NO_USABLE else "invalid_reply"
    )
    split_by: Literal["pages", "duration"] = "pages" if any(it.kind == "slide" for it in index.items) else "duration"
    return OutlineFallback(reason=reason, split_by=split_by)


def _deterministic_outline(index: SourceIndex) -> Outline:
    return repair_outline_with_report(deterministic_outline(index), index)[0]


class OutlineCheckpoint:
    """``note_parts/{outline,outline.meta,source_index}.json`` with optional draft copies."""

    def __init__(
        self,
        task_folder: str,
        index: SourceIndex,
        *,
        publish: bool = True,
        draft_dir: str | None = None,
        reuse: Reuse = Reuse(False),
        allow_fallback: bool = False,
        legacy_fingerprints: tuple[str, ...] = (),
    ):
        self.task_folder = task_folder
        self.index = index
        self.publish = publish
        self.draft_dir = draft_dir
        self.reuse = reuse
        self.allow_fallback = allow_fallback
        self.legacy_fingerprints = legacy_fingerprints

    @staticmethod
    def _outcome(outline: Outline, fallback: OutlineFallback | None, fingerprint: str) -> Outcome:
        return Outcome(
            "outline",
            "Outline",
            value=outline,
            status="fallback" if fallback else "done",
            reused=True,
            error=OUTLINE_NO_USABLE if fallback and fallback.reason == "no_usable_chapters" else None,
            fingerprint=fingerprint,
        )

    def load(self, fingerprint: str) -> Outcome | None:
        if self.draft_dir is not None:
            has_chapters = bool(
                UniversalFileHandler.list_files(self.draft_dir, "ch_*.meta.json", strict=True)
            )
            hit = _saved_outline(
                self.draft_dir, fingerprint, allow_fallback=has_chapters, legacy_fingerprints=self.legacy_fingerprints
            )
            if hit is not None:
                outline, fallback = hit
                if self.publish:
                    save_outline(self.task_folder, self.index, outline, fingerprint, fallback, generation=self.reuse.generation_id)
                return self._outcome(outline, fallback, fingerprint)
        if self.reuse.enabled:
            hit = _saved_outline(
                writer.parts_dir(self.task_folder), fingerprint, allow_fallback=self.allow_fallback, reuse=self.reuse,
                legacy_fingerprints=self.legacy_fingerprints,
            )
            if hit is not None:
                outline, fallback = hit
                if self.publish:
                    _refresh_outline_artifacts(self.task_folder, self.index, outline, fingerprint)
                return self._outcome(outline, fallback, fingerprint)
        return None

    def save(self, outcome: Outcome) -> None:
        if outcome.status == "failed":
            return
        outline: Outline = outcome.value
        fallback = outline_fallback(outcome, self.index)
        fingerprint = outcome.fingerprint
        if self.draft_dir is not None:
            UniversalFileHandler.write_checkpoints(
                _outline_checkpoint_files(self.draft_dir, self.index, outline, fingerprint, fallback)
            )
        if self.publish:
            save_outline(self.task_folder, self.index, outline, fingerprint, fallback, generation=self.reuse.generation_id)


# --- chapter persistence -----------------------------------------------------------------


def describe(chapter: Chapter, outcome: Outcome, model: str) -> ChapterResult:
    """The saved chapter result for an outcome; failed items are recorded as fallback sections."""
    value = outcome.value
    if outcome.status in ("done", "fallback") and isinstance(value, WrittenChapter):
        status: Literal["done", "fallback"] = "done" if outcome.status == "done" else "fallback"
        chars = len(value.markdown)
        rewrite_rounds = value.rewrite_rounds
    else:
        status = "fallback"
        chars = len(writer.fallback_section(chapter, outcome.error))
        rewrite_rounds = 0
    return ChapterResult(
        chapter_id=chapter.id,
        status=status,
        chars=chars,
        attempts=outcome.attempts,
        rewrite_rounds=rewrite_rounds,
        model=model,
        input_sha256=outcome.fingerprint,
        usage=outcome.usage,
        latency_s=outcome.latency_s,
        error=outcome.error[:2000] if outcome.error else None,
        reason=writer.fallback_reason(outcome.error) if status == "fallback" else None,
    )


class ChapterCheckpoint:
    """``ch_NN.md`` + ``ch_NN.meta.json`` in note_parts, with optional draft copies."""

    def __init__(
        self,
        task_folder: str,
        chapter: Chapter,
        *,
        model_getter: Callable[[], str],
        draft_dir: str | None = None,
        draft_reuse: Reuse = Reuse(),
        publish: bool = True,
        reuse: Reuse = Reuse(False),
        observer: NoteObserver | None = None,
        aliases: Mapping[str, str] | None = None,
    ):
        self.task_folder = task_folder
        self.chapter = chapter
        self.model_getter = model_getter
        self.draft_dir = draft_dir
        self.draft_reuse = draft_reuse
        self.publish = publish
        self.reuse = reuse
        self.aliases = aliases or {}
        self.loaded_result: ChapterResult | None = None
        self.stream = _ChapterStream(chapter, observer) if observer is not None else None

    @property
    def key(self) -> str:
        return f"ch_{self.chapter.id:02d}"

    def _outcome_for_loaded(
        self, markdown: str, result: ChapterResult, fingerprint: str, source: Literal["draft", "parts"]
    ) -> Outcome:
        self.loaded_result = result
        return Outcome(
            self.key,
            self.chapter.title,
            value=WrittenChapter(markdown, result.rewrite_rounds, loaded_from=source),
            status="done",
            reused=True,
            attempts=result.attempts,
            usage=result.usage,
            error=result.error,
            fingerprint=fingerprint,
            latency_s=result.latency_s,
        )

    def load(self, fingerprint: str) -> Outcome | None:
        self.loaded_result = None

        def accept(markdown: str, raw: dict) -> tuple[str, ChapterResult] | None:
            try:
                result = ChapterResult.model_validate(raw)
            except ValueError:
                return None
            return (markdown, result) if result.status == "done" else None

        if self.draft_dir is not None:
            base = os.path.join(self.draft_dir, f"ch_{self.chapter.id:02d}")
            hit = self.draft_reuse.load(f"{base}.md", f"{base}.meta.json", fingerprint, accept)
            if hit is not None:
                markdown, result = hit
                return self._outcome_for_loaded(markdown, result, fingerprint, "draft")
        if self.reuse.enabled:
            base = os.path.join(writer.parts_dir(self.task_folder), f"ch_{self.chapter.id:02d}")
            hit = self.reuse.load(f"{base}.md", f"{base}.meta.json", fingerprint, accept)
            if hit is not None:
                markdown, result = hit
                return self._outcome_for_loaded(markdown, result, fingerprint, "parts")
        return None

    def save(self, outcome: Outcome) -> None:
        if outcome.status != "done" or not isinstance(outcome.value, WrittenChapter):
            return
        markdown = outcome.value.markdown
        result = describe(self.chapter, outcome, self.model_getter())
        if self.draft_dir is not None:
            base = os.path.join(self.draft_dir, f"ch_{result.chapter_id:02d}")
            files = writer.chapter_checkpoint_files(base, markdown, result, self.draft_reuse.generation_id)
            UniversalFileHandler.write_checkpoints(files)
        if self.publish:
            writer.save_chapter(self.task_folder, markdown, result, chapter=self.chapter, generation=self.reuse.generation_id)

    def done(self, outcome: Outcome) -> None:
        markdown: str
        if outcome.reused and self.loaded_result is not None:
            result = self.loaded_result
            markdown = outcome.value.markdown
            if self.publish:
                if outcome.value.loaded_from == "draft":
                    writer.save_chapter(self.task_folder, markdown, result, chapter=self.chapter, generation=self.reuse.generation_id)
                elif outcome.value.loaded_from == "parts":
                    writer.register_chapter(self.task_folder, self.chapter, markdown, result)
        else:
            result = describe(self.chapter, outcome, self.model_getter())
            if outcome.status == "done" and isinstance(outcome.value, WrittenChapter):
                markdown = outcome.value.markdown
            else:
                markdown = normalize_citation_keys(writer.fallback_section(self.chapter, outcome.error), self.aliases)
                result.chars = len(markdown)
                if self.publish:
                    writer.save_chapter(self.task_folder, markdown, result, chapter=self.chapter, generation=self.reuse.generation_id)
        if self.stream is not None:
            self.stream.finish(markdown, result, outcome.reused)


# --- repair persistence ------------------------------------------------------------------


@dataclass
class RepairCheckpoint:
    """A checked round fits in one metadata write. The final pair replaces it after validation."""

    base: str
    reuse: Reuse = Reuse()
    reuse_final: bool = True
    progress: RepairProgress | None = field(default=None, init=False)

    @property
    def body_path(self) -> str:
        return f"{self.base}.md"

    @property
    def meta_path(self) -> str:
        return f"{self.base}.meta.json"

    def save_round(self, fingerprint: str, progress: RepairProgress) -> None:
        meta = {"input_sha256": fingerprint, "generation": self.reuse.generation_id, "progress": progress.model_dump()}
        UniversalFileHandler.write_checkpoint(self.meta_path, json.dumps(meta, ensure_ascii=False))

    def _load_progress(self, fingerprint: str) -> RepairProgress | None:
        # A background run can share finished notes, but only its own unfinished edits.
        reuse = Reuse(False, self.reuse.generation) if self.reuse.generation else self.reuse
        if not reuse.enabled:
            return None

        def accept(expected: int, contents: list[str]) -> RepairProgress | None:
            try:
                meta = json.loads(contents[0])
                if not isinstance(meta, dict) or "progress" not in meta or not reuse.matches(meta, fingerprint):
                    return None
                progress = RepairProgress.model_validate(meta["progress"])
            except ValueError:
                logger.warning("Invalid repair progress in %s", self.meta_path)
                return None
            return progress if progress.rounds == expected else None

        # A failed upload can leave a newer paid round on this worker. Recover it before accepting an older one.
        for expected in range(MAX_ROUNDS, 0, -1):
            if progress := UniversalFileHandler.load_checkpoint((self.meta_path,), partial(accept, expected)):
                return progress
        return None

    def load(self, fingerprint: str) -> Outcome | None:
        self.progress = None

        def accept(markdown: str, raw: dict[str, Any]) -> Outcome | None:
            try:
                stats = RenderStats.model_validate(
                    {name: value for name, value in raw.items() if name not in ("input_sha256", "content_sha256", "generation")}
                )
            except ValueError:
                return None
            return Outcome(
                "repair",
                "Render repair",
                value=RepairedNote(markdown, stats),
                status="done",
                reused=True,
                fingerprint=fingerprint,
            )

        if self.reuse_final:
            if final := self.reuse.load(self.body_path, self.meta_path, fingerprint, accept):
                return final
        self.progress = self._load_progress(fingerprint)
        return None

    def save(self, outcome: Outcome) -> None:
        if outcome.status == "failed" or not isinstance(outcome.value, RepairedNote):
            return
        meta = {"input_sha256": outcome.fingerprint, **outcome.value.stats.model_dump(mode="json")}
        if self.reuse.generation_id:
            meta["generation"] = self.reuse.generation_id
        files = UniversalFileHandler.checkpoint_pair(self.body_path, outcome.value.markdown, self.meta_path, meta)
        # A new worker needs the last checked edits until the final body has reached storage.
        UniversalFileHandler.write_checkpoint(self.body_path, files[self.body_path])
        UniversalFileHandler.write_checkpoint(self.meta_path, files[self.meta_path])


@dataclass(frozen=True)
class RepairScope:
    checkpoint: RepairCheckpoint | None = None
    fingerprint: str | None = None
    block_ids: tuple[str, ...] | None = None
    fallback: bool = True
    snapshots: bool = True


class _RepairStore:
    def __init__(self, checkpoints: list[RepairCheckpoint], target: RepairCheckpoint | None):
        self.checkpoints = checkpoints
        self.target = target
        self.progress: RepairProgress | None = None

    def load(self, fingerprint: str) -> Outcome | None:
        for checkpoint in self.checkpoints:
            if hit := checkpoint.load(fingerprint):
                return hit
            if checkpoint.progress:
                self.progress = checkpoint.progress
                break
        return None

    def save(self, outcome: Outcome) -> None:
        if self.target is not None:
            self.target.save(outcome)


def _repair_fingerprint(markdown: str, model: str, effort: str) -> str:
    payload = json.dumps([markdown, model, effort], ensure_ascii=False)
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


# --- generation marker and reuse rule ----------------------------------------------------


def _marker_path(task_folder: str) -> str:
    return os.path.join(writer.parts_dir(task_folder), GENERATION_MARKER)


def _read_json(path: str) -> dict[str, Any]:
    raw = UniversalFileHandler.read_current_file(path)
    if not raw:
        return {}
    try:
        data = json.loads(raw)
    except ValueError:
        logger.warning("Invalid generation metadata in %s", path)
        return {}
    return data if isinstance(data, dict) else {}


def _unfinished(task_folder: str) -> dict[str, Any] | None:
    record = _read_json(_marker_path(task_folder))
    if record.get("paused"):
        return None
    if task_id := record.get("task_id"):
        try:
            task = task_manager.get_task(task_id, strict=True)
        except Exception:
            logger.warning("Could not check completion of note task %s", task_id, exc_info=True)
        else:
            # Starting a new stream cancels a waiting task but preserves its last step.
            if task and (
                task.status in (TaskStatus.COMPLETED, TaskStatus.AWAITING_OUTLINE_REVIEW)
                or (task.status == TaskStatus.CANCELLED and task.current_step == "outline_review")
            ):
                return None
    if record.get("id"):
        return record

    # Older streams left only the paid parts. A saved note makes the next click a fresh request.
    if UniversalFileHandler.read_current_file(os.path.join(task_folder, "note.md")) is not None:
        return None
    languages: set[str] = set()
    found = False
    for path in UniversalFileHandler.list_files(writer.parts_dir(task_folder), "ch_*.meta.json", strict=True):
        meta = _read_json(path)
        if meta.get("status") == "done" and "generation" not in meta:
            found = True
            if isinstance(language := meta.get("language"), str) and language:
                languages.add(language)
    if not found:
        parts = writer.parts_dir(task_folder)
        # A worker can stop after saving a reviewed outline and before completing its first chapter.
        if not UniversalFileHandler.load_checkpoint_pair(
            os.path.join(parts, "outline.json"),
            os.path.join(parts, "outline.meta.json"),
            lambda _body, meta: "generation" not in meta and bool(meta.get("input_sha256")),
        ):
            return None
    return {"legacy": True, "language": languages.pop() if len(languages) == 1 else None}


def _adopt_legacy_parts(task_folder: str, generation: Generation) -> None:
    # A refresh after the outline can interrupt the upgrade before any chapter is read.
    marker = _marker_path(task_folder)
    UniversalFileHandler.write_checkpoint(marker, json.dumps({**generation.model_dump(), "legacy": True}))
    parts = writer.parts_dir(task_folder)
    paths = UniversalFileHandler.list_files(parts, "ch_*.meta.json", strict=True)
    paths.extend([os.path.join(parts, "outline.meta.json"), os.path.join(parts, "repair", "final.meta.json")])

    def unclaimed(body: str, meta: dict) -> tuple[str, dict] | None:
        return (body, meta) if "generation" not in meta else None

    for path in paths:
        base = path.removesuffix(".meta.json")
        body_path = base + (".json" if os.path.basename(base) == "outline" else ".md")
        if pair := UniversalFileHandler.load_checkpoint_pair(body_path, path, unclaimed):
            body, meta = pair
            meta["generation"] = generation.id
            UniversalFileHandler.write_checkpoints(UniversalFileHandler.checkpoint_pair(body_path, body, path, meta))


def resume_language(task_folder: str, clerk_user_id: str) -> str:
    record = _unfinished(task_folder)
    if record is None:
        return "中文"
    if language := record.get("language"):
        return language
    try:
        tasks = task_manager.get_tasks_by_folder(os.path.basename(task_folder), clerk_user_id, TaskType.NOTE_GENERATION)
    except Exception:
        logger.warning("Could not recover the language of %s from its tasks", task_folder, exc_info=True)
    else:
        for task in tasks:
            if task.status == TaskStatus.COMPLETED:
                break
            result = task.result or {}
            for source in (result, result.get("outline_review"), result.get("note_selection")):
                if isinstance(source, dict) and isinstance(source.get("language"), str) and source["language"]:
                    return source["language"]
    return _read_json(os.path.join(writer.parts_dir(task_folder), "run.json")).get("language") or "中文"


def begin_generation(
    task_folder: str, task_id: str | None, language: str, model: str, *, reviewed: bool = False, reuse: bool = False
) -> Generation:
    # Saving a stream finishes outside the recipe lock, possibly on a different worker.
    with folder_projection_lock("note.generation", task_folder):
        if reviewed:
            record = _read_json(_marker_path(task_folder))
            previous = record if record.get("id") and record.get("task_id") == task_id else None
        else:
            previous = _unfinished(task_folder)
        generation = Generation(
            id=(previous or {}).get("id") or uuid.uuid4().hex,
            task_id=task_id,
            language=language,
            model=model,
            resumed=previous is not None,
        )
        if previous and previous.get("legacy") and not reuse:
            _adopt_legacy_parts(task_folder, generation)
        UniversalFileHandler.write_checkpoint(_marker_path(task_folder), generation.model_dump_json())
        return generation


def pause_generation(task_folder: str, generation: Generation) -> None:
    with folder_projection_lock("note.generation", task_folder):
        path = _marker_path(task_folder)
        record = _read_json(path)
        if record.get("id") == generation.id and record.get("task_id") == generation.task_id:
            UniversalFileHandler.write_checkpoint(path, json.dumps({**record, "paused": True}))


def finish_generation(task_folder: str, generation_id: str | None, task_id: str | None) -> None:
    if not generation_id:
        return
    try:
        with folder_projection_lock("note.generation", task_folder):
            record = _read_json(_marker_path(task_folder))
            if record.get("id") != generation_id or record.get("task_id") != task_id:
                return
            if not UniversalFileHandler.remove(_marker_path(task_folder)):
                logger.warning("Could not remove generation marker for %s", task_folder)
    except Exception:
        logger.warning("Could not remove generation marker for %s", task_folder, exc_info=True)


def reuse_active(run: RecipeRun, inputs: NoteInputs) -> Reuse:
    return Reuse(inputs.reuse or run.overlapped, inputs.generation)


# --- steps -------------------------------------------------------------------------------


def _outline(run: RecipeRun) -> list[StepCall]:
    inputs: NoteInputs = run.inputs
    name = outline_lecture_name(run.folder, inputs.lecture_name)
    data_marked = agent_provider_id(run.options.endpoint) is not None
    messages = build_outline_messages(
        inputs.index,
        inputs.texts,
        inputs.language,
        name,
        data_marked=data_marked,
        topic=inputs.topic,
    )
    fingerprint = partial(
        outline_input_sha256,
        inputs.index,
        run.options.model,
        run.options.effort,
        inputs.language,
        provider=run.options.endpoint,
        topic=inputs.topic,
    )
    input_sha = fingerprint(name)
    checkpoint = OutlineCheckpoint(
        run.folder,
        inputs.index,
        publish=inputs.publish,
        draft_dir=inputs.draft_dir,
        reuse=reuse_active(run, inputs),
        allow_fallback=bool(inputs.generation and inputs.generation.resumed),
        legacy_fingerprints=(fingerprint(None), fingerprint("")) if not inputs.lecture_name else (),
    )

    def accept(draft: OutlineDraft) -> Outline:
        parsed = draft.to_outline()
        if not outline_has_usable_chapters(parsed, inputs.index):
            raise ValueError(OUTLINE_NO_USABLE)
        outline, _ = repair_outline_with_report(parsed, inputs.index)
        return outline

    return [
        StepCall(
            key="outline",
            label="Outline",
            messages=messages,
            accept=accept,
            checkpoint=checkpoint,
            fallback=lambda: _deterministic_outline(inputs.index),
            fingerprint=input_sha,
        )
    ]


def _chapter_call(
    run: RecipeRun,
    outline: Outline,
    source_chapter: Chapter,
    *,
    reuse: Reuse,
) -> StepCall:
    inputs: NoteInputs = run.inputs
    messages = writer.build_chapter_messages(
        outline,
        source_chapter,
        slice_for_chapter(source_chapter, inputs.index, inputs.texts),
        inputs.language,
        inputs.topic,
    )
    checkpoint = ChapterCheckpoint(
        run.folder,
        source_chapter,
        model_getter=lambda: run.options.model,
        draft_dir=inputs.draft_dir,
        draft_reuse=inputs.draft_reuse,
        publish=inputs.publish,
        reuse=reuse,
        observer=inputs.observer,
        aliases=inputs.aliases,
    )

    draft_dir: tempfile.TemporaryDirectory[str]

    def context(attempt: int) -> dict[str, Any]:
        nonlocal draft_dir
        # Whole-note and single-chapter locks allow simultaneous attempts for the same chapter.
        draft_dir = tempfile.TemporaryDirectory()
        path = writer.draft_path(draft_dir.name, source_chapter.id, attempt)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        return {"max_chars": source_chapter.max_chars, "draft_path": path}

    def read(attempt: int, output: dict[str, Any], error: Exception | None) -> WrittenChapter:
        with draft_dir as folder:
            draft = writer.read_text(writer.draft_path(folder, source_chapter.id, attempt)).strip()
        fingerprint = call_fingerprint(messages, run.options.model, run.options.effort)
        final = (output.get("final_text") or "").strip()
        text = final if error is None and final.startswith("## ") else draft
        writer.persist_draft(
            run.folder,
            source_chapter.id,
            attempt,
            text,
            input_sha=fingerprint,
        )
        if error is not None and not (writer.TURN_LIMIT in str(error) and draft.startswith("## ")):
            raise error
        return WrittenChapter(text, writer.rewrite_rounds(output.get("steps") or []))

    def accept(reply: WrittenChapter) -> WrittenChapter:
        if not reply.markdown.startswith("## "):
            raise ValueError(f"chapter {source_chapter.id}: output is empty or does not start with '## '")
        return WrittenChapter(
            normalize_citation_keys(reply.markdown, inputs.aliases),
            reply.rewrite_rounds,
        )

    stream = checkpoint.stream

    def cancel_event_on_draft(event: dict[str, Any]) -> None:
        if stream is not None:
            stream.draft(event)

    tools = AgentTools(
        names=("check_length",),
        context=context,
        read=read,
        max_turns=writer.MAX_TURNS,
        timeout=writer.AGENT_TIMEOUT_S,
        on_event=cancel_event_on_draft if stream is not None else None,
    )
    return StepCall(
        key=checkpoint.key,
        label=source_chapter.title,
        messages=messages,
        accept=accept,
        checkpoint=checkpoint,
        tools=tools,
        done=checkpoint.done,
    )


def _chapters(run: RecipeRun) -> list[StepCall | Outcome]:
    inputs: NoteInputs = run.inputs
    outline: Outline = run.value("outline")
    reuse = reuse_active(run, inputs)
    items: list[StepCall | Outcome] = []
    for chapter in outline.chapters:
        source_chapter = writer.canonical_chapter(chapter, inputs.aliases)
        if chapter.id in inputs.kept:
            markdown, meta = inputs.kept[chapter.id]
            items.append(
                Outcome(
                    f"ch_{chapter.id:02d}",
                    source_chapter.title,
                    value=WrittenChapter(markdown, meta.rewrite_rounds),
                    status="done" if meta.status == "done" else "fallback",
                    reused=True,
                    attempts=meta.attempts,
                    usage=meta.usage,
                    error=meta.error,
                    fingerprint=meta.input_sha256,
                    latency_s=meta.latency_s,
                )
            )
            continue
        items.append(_chapter_call(run, outline, source_chapter, reuse=reuse))
    return items


def merge_note(
    outline: Outline,
    chapter_markdown: Mapping[int, str],
    task_folder: str,
    *,
    report: dict,
    aliases: Mapping[str, str] | None,
    convert_images: bool = True,
) -> str:
    """Assemble and normalize the chapter bodies before optional render repair."""
    markdown = merge_chapters(outline, dict(chapter_markdown), report, aliases=aliases)
    return finalize_note(markdown, task_folder, convert_images=convert_images)


def _merge(run: RecipeRun) -> str:
    inputs: NoteInputs = run.inputs
    outline: Outline = run.value("outline")
    outcomes = run.outcomes["chapters"]
    failures = [outcome for outcome in outcomes if outcome.status == "failed"]
    if failures and (inputs.strict or len(failures) == len(outcomes)):
        raise ChaptersFailed(failures, all_failed=len(failures) == len(outcomes))
    if inputs.observer is not None:
        inputs.observer.stage("merge")
    chapter_markdown: dict[int, str] = {}
    for chapter, outcome in zip(outline.chapters, outcomes, strict=True):
        source_chapter = writer.canonical_chapter(chapter, inputs.aliases)
        if isinstance(outcome.value, WrittenChapter):
            chapter_markdown[chapter.id] = outcome.value.markdown
        else:
            chapter_markdown[chapter.id] = normalize_citation_keys(
                writer.fallback_section(source_chapter, outcome.error), inputs.aliases
            )
    if inputs.section is not None:
        markdown = merge_chapter(outline, chapter_markdown, inputs.section, aliases=inputs.aliases)
        return finalize_note(markdown, run.folder, convert_images=inputs.convert_images)
    return merge_note(
        outline,
        chapter_markdown,
        run.folder,
        report=inputs.merge_report,
        aliases=inputs.aliases,
        convert_images=inputs.convert_images,
    )


def _repair_store(run: RecipeRun, inputs: NoteInputs, scope: RepairScope) -> _RepairStore:
    reuse = reuse_active(run, inputs)
    target: RepairCheckpoint | None
    if scope.checkpoint is not None:
        checkpoints: list[RepairCheckpoint] = [scope.checkpoint]
        target = scope.checkpoint
    elif inputs.section is not None:
        key = f"ch_{inputs.section:02d}"
        chapter = next((outcome.value for outcome in run.outcomes.get("chapters", []) if outcome.key == key), None)
        # A waiter reading the published chapter shares the repair that preceded publication.
        published = isinstance(chapter, WrittenChapter) and chapter.loaded_from == "parts"
        section = RepairCheckpoint(
            os.path.join(writer.parts_dir(run.folder), "repair", key),
            reuse=Reuse() if published else inputs.draft_reuse,
            reuse_final=reuse.enabled or inputs.draft_reuse.generation is not None,
        )
        checkpoints = [section]
        target = section
    elif inputs.draft_dir is not None:
        draft = RepairCheckpoint(os.path.join(inputs.draft_dir, "repair"))
        checkpoints = [draft]
        if reuse.enabled:
            checkpoints.append(RepairCheckpoint(os.path.join(writer.parts_dir(run.folder), "repair", REPAIR_FINAL_BASE)))
        target = draft
    else:
        final = RepairCheckpoint(os.path.join(writer.parts_dir(run.folder), "repair", REPAIR_FINAL_BASE), reuse)
        checkpoints = [final]
        target = final if inputs.publish else None
    return _RepairStore(checkpoints, target)


def _repair(run: RecipeRun) -> list[StepWork | Outcome]:
    inputs: NoteInputs = run.inputs
    markdown = run.value("merge")
    scope = inputs.repair
    if scope is None:
        return [Outcome("repair", "Render repair", value=RepairedNote(markdown, RenderStats()), status="skipped")]
    if inputs.observer is not None:
        inputs.observer.stage("repair")
    sources = (
        load_citation_sources(run.folder, inputs.index.duration_sec)
        if isinstance(inputs.sources, _Unset)
        else inputs.sources
    )
    model = run.options.model
    effort = run.options.effort or "medium"
    fingerprint = scope.fingerprint or _repair_fingerprint(markdown, model, effort)
    store = _repair_store(run, inputs, scope)

    def on_round(current_markdown: str, stats: RenderStats, edits: dict[str, str]) -> None:
        # A targeted repair without any accepted edit fails and must allow a fresh attempt.
        if store.target is not None and (scope.fallback or edits):
            store.target.save_round(fingerprint, RepairProgress(rounds=stats.repair_rounds, edits=edits))
        if scope.snapshots:
            persist_repair_state(run.folder, f"round_{stats.repair_rounds:02d}", current_markdown, stats)

    def work(ask: Any) -> RepairedNote:
        def round_fn(
            blocks: list[dict[str, str]], pending: list[str], issues: dict[str, list[Any]]
        ) -> bool:
            try:
                ask_round(ask, blocks, pending, issues)
            except CallFailed as exc:
                logger.warning(
                    "render_repair_agent_failed",
                    extra={"model": model, "blocks": pending, "error": str(exc)},
                )
                return False
            except BillingBlockedError:
                # The paid edits stay; the deterministic fallback handles what is left.
                return True
            return False

        repaired, stats = repair_with_ask(
            markdown,
            sources,
            round_fn=round_fn,
            block_ids=scope.block_ids,
            fallback=scope.fallback,
            progress=store.progress,
            on_round=on_round,
            timeout_for=run.timeout,
            model=model,
        )
        return RepairedNote(repaired, stats)

    def done(outcome: Outcome) -> None:
        if outcome.status == "failed" or not isinstance(outcome.value, RepairedNote):
            return
        if scope.snapshots:
            persist_repair_state(run.folder, REPAIR_FINAL_BASE, outcome.value.markdown, outcome.value.stats)

    return [
        StepWork(
            key="repair",
            label="Render repair",
            work=work,
            fingerprint=fingerprint,
            checkpoint=store,
            done=done,
        )
    ]


def _prompt(filename: str) -> str:
    with open(get_poml_prompt_path(filename), encoding="utf-8") as source:
        return source.read()


RECIPE = register_recipe(
    Recipe(
        name="note.generate",
        description=(
            "Generate a chaptered note: outline, chapters, merge, render repair. "
            "Each step's tools list names public Operations. The prompts also name internal CLI tools "
            "provided by the built-in agent (check_length, render_check and edit_block)."
        ),
        purpose="note_generation",
        steps=(
            Step(
                name="outline",
                description="Plan the chapters from the source material.",
                prompt=_prompt("outline.poml"),
                inputs=("slides.page_analysis", "recording.page_analysis", "recording.transcript"),
                produces="note.outline",
                output=OutlineDraft,
                attempts=2,
                max_tokens=16_000,
                plan=_outline,
            ),
            Step(
                name="chapters",
                description="Write every chapter from its source slice in parallel.",
                prompt=_prompt("generate_chapter.poml"),
                inputs=("note.outline", "slides.page_analysis", "recording.page_analysis", "recording.transcript"),
                produces="note.chapter",
                per="chapter",
                attempts=3,
                plan=_chapters,
            ),
            Step(
                name="merge",
                description="Merge the chapters into one note.",
                prompt=MERGE_PROMPT,
                inputs=("note.outline", "note.chapter"),
                produces="note.merged",
                compute=_merge,
            ),
            Step(
                name="repair",
                description="Check and repair the rendered note blocks.",
                prompt=REPAIR_SYSTEM,
                inputs=("note.merged", "note.outline", "note.chapter"),
                produces="note.final",
                attempts=1,
                max_tokens=None,
                plan=_repair,
            ),
        ),
    )
)

GOAL = register_goal(
    Goal(
        name="note.generate",
        description="Generate a complete chaptered note from its parsed sources.",
        target="note.final",
        sources=("slides.page_analysis", "recording.page_analysis", "recording.transcript"),
        budget=Budget(tokens=2_000_000, minutes=120, submissions=10),
        recipe=RECIPE.name,
    )
)
