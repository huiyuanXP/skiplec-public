"""Regenerate one chapter of a chaptered note and return its section, ready to replace that H2 in the editor.

The chapter is written to a resumable draft, merged against the
other saved chapters exactly as ``merge_chapters`` would place it, finalized
(LaTeX delimiters, image references) and render-repaired on its own. The chapter
checkpoint (``ch_NN.md`` / ``ch_NN.meta.json``) is updated once all of that succeeded,
so a failed or cancelled run leaves it to the runs that did; ``note.md`` stays as the
user last saved it, since the editor swaps the section in and autosaves.
"""

import hashlib
import json
import os
import re
import uuid
from collections import Counter
from collections.abc import Callable, Sequence
from dataclasses import dataclass

from app.gateway.billing import balance_refusal
from app.kernel.recipe_runner import RunOptions, StepFailed
from app.note_generation.chaptered import pipeline
from app.note_generation.chaptered import recipe as chaptered_recipe
from app.note_generation.chaptered.models import Chapter, ChapterResult, Generation, Outline, OutlineFallback
from app.note_generation.chaptered.render_check import load_citation_sources
from app.note_generation.chaptered.source_index import (
    build_source_index,
    load_source_texts_with_aliases,
)
from app.note_generation.chaptered.writer import EventSink, GenerationCancelled, parts_dir, save_chapter
from app.note_generation.enrichment.sections import split_note
from app.note_generation.topic import load_topic
from app.shared.logger import get_logger
from app.shared.path_helper import StorageWriteError, UniversalFileHandler

logger = get_logger(__name__)

DEFAULT_LANGUAGE = "中文"
_MARKUP = re.compile(r"[*_`]")
_HEADING_LINE = re.compile(r"^#{1,6}\s+\S")
_CONTENT_SHINGLE_CHARS = 12
# The rewrite replaces the clicked section, so at least half of the chapter's text fragments
# must still live in that section; a new section beside a moved or deleted chapter has its own text.
_SAME_CHAPTER_SHINGLE_RATIO = 0.5


class OutlineMissing(LookupError):
    """The note has no ``note_parts/outline.json``: it was not generated chapter by chapter."""


class ChapterNotFound(LookupError):
    """The clicked H2 cannot be matched to exactly one outline chapter by name or by document order."""


class ChapterRegenerationFailed(RuntimeError):
    """Every attempt failed; the previous checkpoint is kept."""


@dataclass
class RegeneratedChapter:
    markdown: str
    result: ChapterResult


def _chapter_paths(task_folder: str, chapter_id: int) -> tuple[str, str]:
    base = os.path.join(parts_dir(task_folder), f"ch_{chapter_id:02d}")
    return f"{base}.md", f"{base}.meta.json"


def _clear_draft(directory: str, key: str) -> None:
    try:
        strict = UniversalFileHandler._get_s3_key_from_path(directory) is not None
        for suffix in (".meta.json", ".md"):
            path = os.path.join(directory, key + suffix)
            if not UniversalFileHandler.remove(path, strict=strict):
                raise StorageWriteError(f"Could not remove {path}")
    except Exception:
        logger.warning("Could not clear completed chapter draft %s in %s", key, directory, exc_info=True)


def load_outline(task_folder: str) -> Outline:
    raw = UniversalFileHandler.read_current_file(os.path.join(parts_dir(task_folder), "outline.json"))
    if not raw:
        raise OutlineMissing(task_folder)
    try:
        return Outline.model_validate_json(raw)
    except ValueError as exc:
        raise OutlineMissing(task_folder) from exc


def load_outline_fallback(task_folder: str) -> OutlineFallback | None:
    """The recorded reason an outline was split deterministically, or ``None`` for a model-made outline."""
    raw = UniversalFileHandler.read_file(os.path.join(parts_dir(task_folder), "outline.meta.json"))
    if not raw:
        return None
    try:
        data = json.loads(raw)
    except ValueError:
        return None
    fallback = data.get("fallback") if isinstance(data, dict) else None
    if not fallback:
        return None
    try:
        return OutlineFallback.model_validate(fallback)
    except ValueError:
        return None


def _saved_run(task_folder: str) -> dict:
    raw = UniversalFileHandler.read_current_file(os.path.join(parts_dir(task_folder), "run.json"))
    try:
        run = json.loads(raw) if raw else {}
    except ValueError:
        return {}
    return run if isinstance(run, dict) else {}


def run_writer_model(task_folder: str) -> str:
    """The writer model recorded in ``note_parts/run.json`` for notes without a writer task."""
    models = _saved_run(task_folder).get("models")
    value = models.get("writer") if isinstance(models, dict) else None
    return value.strip() if isinstance(value, str) else ""


def saved_language(task_folder: str) -> str:
    """The note language recorded in ``note_parts/run.json``, else ``DEFAULT_LANGUAGE``."""
    return _saved_run(task_folder).get("language") or DEFAULT_LANGUAGE


def normalize_title(text: str) -> str:
    """Heading text as the editor shows it, for matching: no ``#`` prefix or emphasis markup, casefolded."""
    text = re.sub(r"^#{1,6}\s+", "", text.strip())
    return " ".join(_MARKUP.sub("", text).split()).casefold()


def _content_words(markdown: str) -> str:
    """Section text without its heading line, keeping only word characters, casefolded."""
    lines = markdown.splitlines()
    for i, line in enumerate(lines):
        if line.strip():
            if _HEADING_LINE.match(line.strip()):
                lines = lines[:i] + lines[i + 1 :]
            break
    return re.sub(r"\W", "", "".join(lines)).casefold()


def _content_shingles(words: str) -> set[str]:
    return {words[i : i + _CONTENT_SHINGLE_CHARS] for i in range(len(words) - _CONTENT_SHINGLE_CHARS + 1)}


def _section_holds_chapter(section_markdown: str, chapter_markdown: str) -> bool:
    """Whether the clicked section still carries this chapter's body text."""
    section = _content_words(section_markdown)
    chapter = _content_words(chapter_markdown)
    if not chapter:
        return False
    shingles = _content_shingles(chapter)
    if not shingles:
        return chapter in section
    present = shingles & _content_shingles(section)
    return len(present) >= _SAME_CHAPTER_SHINGLE_RATIO * len(shingles)


def _saved_heading(task_folder: str, chapter_id: int) -> str:
    markdown = UniversalFileHandler.read_current_file(_chapter_paths(task_folder, chapter_id)[0]) or ""
    first = next((line for line in markdown.splitlines() if line.strip()), "")
    return first if first.startswith("## ") else ""


def _chapter_names(outline: Outline, task_folder: str) -> dict[int, set[str]]:
    """Normalized names that identify each outline chapter: its outline title and its saved H2."""
    names: dict[int, set[str]] = {}
    for chapter in outline.chapters:
        title = normalize_title(chapter.title)
        saved = normalize_title(_saved_heading(task_folder, chapter.id))
        names[chapter.id] = {name for name in (title, saved) if name}
    return names


def resolve_chapter(
    outline: Outline,
    task_folder: str,
    title: str,
    index: int | None,
    headings: Sequence[str] | None = None,
    note_markdown: str | None = None,
) -> Chapter:
    """The outline chapter the editor's clicked H2 belongs to.

    Each chapter is recognized by its outline title and by its saved H2, both through
    ``normalize_title``. With ``headings`` (all top-level H2 texts of the document in order,
    ``index`` the 1-based position of ``title``), a heading whose text appears once in the
    document and belongs to exactly one chapter anchors that chapter; clicking an anchor
    returns it even when the user moved the chapter. Otherwise the clicked heading is paired
    in document order with the unanchored outline chapters lying between its neighbouring
    anchors, when both sides have the same count and the anchors keep outline order; that
    pairing also requires the saved ``note_markdown`` to have as many sections as ``headings`` and the
    clicked section to still carry the candidate chapter's body text. Without ``headings``
    only a unique name match resolves. Everything else raises ``ChapterNotFound``.
    """
    wanted = normalize_title(title or "")
    names = _chapter_names(outline, task_folder)
    if headings is None:
        matches = [chapter for chapter in outline.chapters if wanted in names[chapter.id]]
        if len(matches) == 1:
            return matches[0]
        raise ChapterNotFound(f"title={title!r} index={index}")

    norm = [normalize_title(heading) for heading in headings]
    if index is None or not 1 <= index <= len(norm) or norm[index - 1] != wanted:
        raise ChapterNotFound(f"title={title!r} index={index}")

    counts = Counter(norm)
    owners: dict[str, list[int]] = {}
    for chapter in outline.chapters:
        for name in names[chapter.id]:
            owners.setdefault(name, []).append(chapter.id)
    positions: dict[int, list[int]] = {}
    for pos, text in enumerate(norm, 1):
        ids = owners.get(text, []) if text and counts[text] == 1 else []
        if len(ids) == 1:
            positions.setdefault(ids[0], []).append(pos)
    anchor_by_pos = {found[0]: chapter_id for chapter_id, found in positions.items() if len(found) == 1}
    chapters = {chapter.id: chapter for chapter in outline.chapters}
    if index in anchor_by_pos:
        return chapters[anchor_by_pos[index]]

    order = {chapter.id: i for i, chapter in enumerate(outline.chapters)}
    prev = max((pos for pos in anchor_by_pos if pos < index), default=0)
    following = min((pos for pos in anchor_by_pos if pos > index), default=len(norm) + 1)
    low = order[anchor_by_pos[prev]] if prev else -1
    high = order[anchor_by_pos[following]] if following <= len(norm) else len(outline.chapters)
    if low >= high:
        raise ChapterNotFound(f"title={title!r} index={index}")
    doc_gaps = [pos for pos in range(prev + 1, following) if pos not in anchor_by_pos]
    outline_gaps = [
        chapter
        for i, chapter in enumerate(outline.chapters)
        if low < i < high and chapter.id not in anchor_by_pos.values()
    ]
    if len(doc_gaps) != len(outline_gaps):
        raise ChapterNotFound(f"title={title!r} index={index}")
    chapter = outline_gaps[doc_gaps.index(index)]
    if note_markdown is None:
        raise ChapterNotFound(f"title={title!r} index={index}")
    sections = split_note(note_markdown)
    # The editor's heading text leaves out formulas, so the section count and the body text decide.
    if len(sections.chapters) != len(norm):
        raise ChapterNotFound(f"title={title!r} index={index}")
    saved_chapter = UniversalFileHandler.read_current_file(_chapter_paths(task_folder, chapter.id)[0]) or ""
    if not _section_holds_chapter(sections.chapters[index - 1].text, saved_chapter):
        raise ChapterNotFound(f"title={title!r} index={index}")
    return chapter


def _kept_chapters(task_folder: str, outline: Outline, chapter_id: int, model: str) -> dict[int, tuple[str, ChapterResult]]:
    kept: dict[int, tuple[str, ChapterResult]] = {}
    for saved in outline.chapters:
        if saved.id == chapter_id:
            continue
        markdown = UniversalFileHandler.read_current_file(_chapter_paths(task_folder, saved.id)[0]) or ""
        kept[saved.id] = (
            markdown,
            ChapterResult(chapter_id=saved.id, status="done", chars=len(markdown), model=model, input_sha256=""),
        )
    return kept


def regenerate_chapter(
    task_folder: str,
    outline: Outline,
    chapter: Chapter,
    model: str,
    effort: str | None = "medium",
    *,
    language: str = "中文",
    clerk_user_id: str = "",
    task_id: str | None = None,
    provider: str | None = None,
    retry_wait: float = 2.0,
    on_event: EventSink | None = None,
    should_cancel: Callable[[], bool] | None = None,
) -> RegeneratedChapter:
    """Rewrite ``chapter`` and return its finalized, render-repaired section.

    ``on_event`` receives the chapter's ``chapter_text`` snapshots and ``chapter_done``; raising
    ``GenerationCancelled`` from it stops the agent. ``should_cancel`` is asked after the repair,
    which reports no events. A chapter that ends as a fallback raises ``InsufficientBalanceError``
    when the balance is negative and ``ChapterRegenerationFailed`` otherwise. The checkpoint changes
    only when the section is returned, since the editor receives no other draft.
    """
    index = build_source_index(task_folder)
    texts, aliases = load_source_texts_with_aliases(task_folder)
    md_path, meta_path = _chapter_paths(task_folder, chapter.id)

    # Read before the paid rewrite: the section is merged against every other saved chapter
    # and checked against the task's citation sources.
    kept = _kept_chapters(task_folder, outline, chapter.id, model)
    sources = load_citation_sources(task_folder, index.duration_sec)
    observer: chaptered_recipe.NoteObserver = (
        pipeline.EventObserver(on_event, stages=False) if on_event else chaptered_recipe.NoteObserver()
    )
    draft_dir = os.path.join(task_folder, ".staging", "chapter_rewrite")
    inputs = chaptered_recipe.NoteInputs(
        index=index,
        texts=texts,
        aliases=aliases,
        language=language,
        topic=load_topic(task_folder),
        reuse=False,
        draft_dir=draft_dir,
        publish=False,
        kept=kept,
        strict=True,
        section=chapter.id,
        repair=chaptered_recipe.RepairScope(snapshots=False),
        sources=sources,
        observer=observer,
    )
    options = RunOptions(
        model=model,
        effort=effort,
        endpoint=provider,
        clerk_user_id=clerk_user_id,
        task_id=task_id,
        retry_wait=retry_wait,
        should_stop=should_cancel or (lambda: False),
    )
    key = f"ch_{chapter.id:02d}"
    with pipeline.note_run(task_folder, options, scope=key) as run:
        previous_markdown = UniversalFileHandler.read_current_file(md_path) or ""
        previous_meta = UniversalFileHandler.read_current_file(meta_path) or ""
        # Publishing advances the base even for identical text, including on workers with a stale local draft.
        base = hashlib.sha256(previous_meta.encode()).hexdigest()
        inputs.draft_reuse = chaptered_recipe.Reuse(
            False, Generation(id=base, task_id=None, language=language, model=model, resumed=True)
        )
        try:
            repaired = run.execute(inputs, given={"outline": outline})
        except chaptered_recipe.ChaptersFailed as exc:
            failure = next((outcome for outcome in exc.failures if outcome.key == key), exc.failures[0])
            if refusal := balance_refusal(clerk_user_id):
                raise refusal from exc
            raise ChapterRegenerationFailed(failure.error or "chapter generation failed") from exc
        except StepFailed as exc:
            outcomes = run.outcomes.get("repair") or []
            if outcomes and isinstance(outcomes[0].cause, BaseException):
                raise outcomes[0].cause from None
            raise ChapterRegenerationFailed("chapter generation failed") from exc
        outcome = next(outcome for outcome in run.outcomes["chapters"] if outcome.key == key)
        markdown = outcome.value.markdown
        result = chaptered_recipe.describe(chapter, outcome, model)
        if should_cancel is not None and should_cancel():
            raise GenerationCancelled("chapter regeneration stream closed")
        if outcome.value.loaded_from != "parts":
            try:
                save_chapter(task_folder, markdown, result, chapter=chapter, generation=uuid.uuid4().hex)
            except StorageWriteError:
                # One file of the pair may have landed, and "keep" reads the chapter text alone.
                if previous_markdown and previous_meta:
                    try:
                        UniversalFileHandler.write_checkpoints({md_path: previous_markdown, meta_path: previous_meta})
                    except StorageWriteError:
                        logger.error("Failed to restore chapter %s under %s", chapter.id, task_folder, exc_info=True)
                raise
            _clear_draft(draft_dir, key)
    render = repaired.stats
    logger.info(
        f"[CHAPTERED] Regenerated chapter {chapter.id} ({result.chars} chars, "
        f"{result.rewrite_rounds} rewrite rounds, render issues after repair: "
        f"{render.issues_after if render else 0})"
    )
    return RegeneratedChapter(markdown=repaired.markdown, result=result)
