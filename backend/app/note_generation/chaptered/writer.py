"""Chapter prompt rendering, checkpoints and registration for the ``note.generate`` recipe.

The recipe runner drives the chapter agents: each agent runs through the Node CLI with the
``check_length`` tool bound to the chapter's ``max_chars`` and writes checked drafts to
an isolated temporary directory. This module renders the chapter prompt, reads
and writes the ``ch_NN.md`` / ``ch_NN.meta.json`` checkpoint pair, registers ``note.chapter``
artifacts and records attempt drafts.
"""

import json
import os
import re
from collections.abc import Callable, Mapping
from functools import partial

import poml

from app.kernel import artifacts
from app.kernel.artifact_legacy import record_chapter_draft
from app.kernel.artifacts import Artifact, best_effort_record, record_text_artifact
from app.kernel.pending_outputs import Output, register_outputs
from app.note_generation.chaptered.models import (
    Chapter,
    ChapterResult,
    Outline,
)
from app.note_generation.chaptered.source_index import canonical_slide_key
from app.note_generation.poml_templates import get_poml_prompt_path
from app.shared.logger import get_logger
from app.shared.path_helper import UniversalFileHandler

logger = get_logger(__name__)

MAX_TURNS = 12  # write + check, up to ten rewrite rounds, DONE
AGENT_TIMEOUT_S = 900
CITATIONS_PER_LINE = 3
TURN_LIMIT = "maximum provider turn limit"
CHAPTER_TEXT_INTERVAL_S = 0.3

EventSink = Callable[[dict], None]
"""Receives pipeline events as plain dicts; called from chapter worker threads, so it must be thread-safe.

Raising ``GenerationCancelled`` from the sink stops the run: the chapter's Node agent is killed and
queued chapters never start.
"""


class GenerationCancelled(Exception):
    """Raised by an event sink whose consumer is gone (e.g. the SSE client disconnected)."""


def parts_dir(task_folder: str) -> str:
    return os.path.join(task_folder, "note_parts")


_CHAPTER_PART = re.compile(r"^ch_(\d+)\.(md|meta\.json)$")


def prune_chapter_parts(task_folder: str, keep: int) -> None:
    """Remove ``ch_NN.*`` files of chapters numbered above ``keep``, so ``note_parts`` mirrors the outline."""
    for path in UniversalFileHandler.list_files(parts_dir(task_folder), "ch_*"):
        match = _CHAPTER_PART.match(os.path.basename(path))
        if match and int(match.group(1)) > keep:
            UniversalFileHandler.remove(path)


def _mmss(seconds: float) -> str:
    s = int(seconds)
    return f"{s // 60:02d}:{s % 60:02d}"


def build_chapter_messages(
    outline: Outline, chapter: Chapter, chapter_slice: dict, language: str = "中文", topic: str | None = None
) -> list[dict]:
    """Rendered ``generate_chapter.poml`` as ``[system, user]`` chat messages."""
    by_id = {c.id: c for c in outline.chapters}
    prev, nxt = by_id.get(chapter.id - 1), by_id.get(chapter.id + 1)
    context = {
        "lecture_title": outline.lecture_title,
        "lecture_summary": outline.summary,
        "language": language,
        "topic": topic or "",
        "glossary_text": "\n".join(f"{g.term} — {g.definition} — 第 {g.first_chapter} 章" for g in outline.glossary),
        "chapter_id": chapter.id,
        "chapter_count": len(outline.chapters),
        "chapter_title": chapter.title,
        "chapter_summary": chapter.summary,
        "prev_id": prev.id if prev else "",
        "prev_summary": prev.summary if prev else "",
        "next_id": nxt.id if nxt else "",
        "next_title": nxt.title if nxt else "",
        "refers_text": "\n".join(
            f"{r} — {by_id[r].title} — {by_id[r].summary}" for r in chapter.refers_to if r in by_id
        ),
        "max_chars": chapter.max_chars,
        "slides_json": json.dumps(chapter_slice["slides"], ensure_ascii=False) if chapter_slice["slides"] else "",
        "context_json": json.dumps(chapter_slice["context"], ensure_ascii=False) if chapter_slice["context"] else "",
        "frames_json": json.dumps(chapter_slice["frames"], ensure_ascii=False) if chapter_slice["frames"] else "",
        "transcript_text": "\n".join(f"[{_mmss(s.start)}] {s.text}" for s in chapter_slice["transcript"]),
    }
    return poml.poml(get_poml_prompt_path("generate_chapter.poml"), context, format="openai_chat")["messages"]


def canonical_chapter(chapter: Chapter, aliases: Mapping[str, str]) -> Chapter:
    """A chapter view whose source keys cite the current PDF hash; the saved outline stays unchanged."""
    if not aliases:
        return chapter

    def canonical(keys: list[str]) -> list[str]:
        return list(dict.fromkeys(canonical_slide_key(key, aliases) for key in keys))

    slide_keys = canonical(chapter.slide_keys)
    context_keys = canonical(chapter.context_keys)
    if slide_keys == chapter.slide_keys and context_keys == chapter.context_keys:
        return chapter
    return chapter.model_copy(update={"slide_keys": slide_keys, "context_keys": context_keys})


def fallback_reason(error: str | None) -> str:
    """Only fixed messages may appear in the note and the public event stream."""
    detail = (error or "").lower()
    if "insufficient balance" in detail or "insufficient token balance" in detail or "insufficient_balance" in detail:
        return "账户余额不足。Insufficient balance."
    if "not configured" in detail or "endpoint_not_configured" in detail:
        return "Endpoint 未配置。Endpoint is not configured."
    if "endpoint" in detail and ("disabled" in detail or "not found" in detail):
        return "Endpoint 已停用或已删除。Endpoint is disabled or missing."
    if "timed out" in detail or "timeout" in detail:
        return "模型响应超时。The model timed out."
    if TURN_LIMIT in detail:
        return "已达到写作轮数上限。The writing turn limit was reached."
    return "模型未能生成可用的章节。The model could not produce a usable chapter."


def fallback_section(chapter: Chapter, error: str | None = None) -> str:
    """Placeholder for a chapter that failed every attempt: title, its slide citations, retry hint."""
    keys = chapter.slide_keys
    lines = [
        "".join(f"*slides-[{k}]" for k in keys[i : i + CITATIONS_PER_LINE])
        for i in range(0, len(keys), CITATIONS_PER_LINE)
    ]
    body = "\n".join(f"- {line}" for line in lines)
    note = "> 本章生成失败，请单独重试本章。This chapter failed; retry it individually."
    return f"## {chapter.title}\n\n{note}\n> {fallback_reason(error)}\n" + (f"\n{body}\n" if body else "")


def rewrite_rounds(steps: list[dict]) -> int:
    return sum(1 for s in steps if s.get("tool") == "check_length" and s.get("status") == "error")


def read_text(path: str) -> str:
    try:
        with open(path, encoding="utf-8") as f:  # local-ok: draft written by the check_length tool
            return f.read()
    except OSError:
        return ""


def draft_path(task_folder: str, chapter_id: int, attempt: int) -> str:
    """Draft location relative to the temporary or published root."""
    return os.path.join(
        parts_dir(task_folder), "drafts", f"ch_{chapter_id:02d}", f"attempt_{attempt:02d}", "draft.md"
    )


def persist_draft(
    task_folder: str,
    chapter_id: int,
    attempt: int,
    draft_text: str,
    *,
    input_sha: str | None,
) -> None:
    """Sync the attempt's draft to storage and register it; failures only log a warning."""
    path = draft_path(task_folder, chapter_id, attempt)

    def persist() -> None:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        UniversalFileHandler.write_file(path, draft_text)
        record_chapter_draft(
            task_folder,
            chapter_id,
            attempt,
            draft_text,
            params_hash=input_sha,
        )

    best_effort_record(
        "note.chapter.draft", persist, task_folder=task_folder, chapter_id=chapter_id, attempt=attempt
    )


def register_chapter(
    task_folder: str, chapter: Chapter, markdown: str, result: ChapterResult
) -> Artifact | None:
    specs = [("note.outline", "outline"), ("note.source_index", "source_index")]
    if chapter.slide_keys or chapter.context_keys:
        specs.append(("slides.page_analysis", "*"))
    if chapter.time_range:
        specs.extend([("recording.page_analysis", "*"), ("recording.transcript", "*")])
    output = Output(
        "note.chapter",
        f"ch_{result.chapter_id:02d}",
        markdown,
        media_type="text/markdown; charset=utf-8",
        producer="recipe:notegen",
        inputs=tuple(specs),
        params_hash=result.input_sha256,
    )
    return register_outputs(task_folder, output)[0]


def chapter_checkpoint_files(
    base: str, markdown: str, result: ChapterResult, generation: str | None = None
) -> dict[str, str]:
    meta = result.model_dump(mode="json")
    if generation:
        meta["generation"] = generation
    return UniversalFileHandler.checkpoint_pair(
        f"{base}.md", markdown, f"{base}.meta.json", meta
    )


def write_registered_parts(task_folder: str, files: dict[str, str], *previous: Artifact | None) -> None:
    """Stepwise regeneration reads these files, so publish them only after registration succeeds."""
    before: dict[str, str] = {}
    try:
        before = {path: text for path in files if (text := UniversalFileHandler.read_current_file(path)) is not None}
        UniversalFileHandler.write_checkpoints(files)
    except Exception:
        # Some of the files may have landed, and "keep" reads the chapter text alone.
        try:
            UniversalFileHandler.write_checkpoints(before)
        except Exception:
            logger.warning("Could not restore the previous note parts under %s", task_folder, exc_info=True)
        for head in previous:
            if head is not None:
                best_effort_record(
                    f"{head.kind}.restore",
                    partial(artifacts.restore_artifact_head, task_folder, head),
                    task_folder=task_folder,
                    key=head.key,
                )
        raise


def save_chapter(
    task_folder: str,
    markdown: str,
    result: ChapterResult,
    *,
    chapter: Chapter,
    generation: str | None = None,
    lineage: dict | None = None,
    reuse_head: Artifact | None = None,
) -> Artifact | None:
    """Persist ``ch_NN.md`` + ``ch_NN.meta.json`` and register ``note.chapter``."""
    key = f"ch_{result.chapter_id:02d}"
    files = chapter_checkpoint_files(os.path.join(parts_dir(task_folder), key), markdown, result, generation)
    if reuse_head is not None:
        UniversalFileHandler.write_checkpoints(files)
        return reuse_head
    if lineage is not None:
        workspace = artifacts.workspace_for_task_folder(task_folder)
        previous = artifacts.get_artifact_store().head(workspace, "note.chapter", key)
        # Identical markdown can come from different inputs, each with its own checkpoint.
        saved = record_text_artifact(
            task_folder,
            "note.chapter",
            key,
            markdown,
            media_type="text/markdown; charset=utf-8",
            producer="recipe:notegen",
            input_lineage=lineage,
            params_hash=result.input_sha256,
        )
        write_registered_parts(task_folder, files, previous)
        return saved
    UniversalFileHandler.write_checkpoints(files)
    return register_chapter(task_folder, chapter, markdown, result)
