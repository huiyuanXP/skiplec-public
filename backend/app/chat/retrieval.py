"""Bounded note reads, chunking and ranking for selected Chat sources."""

from __future__ import annotations

import html
import os
import re
from collections import Counter
from dataclasses import dataclass, field
from typing import Any

from app.shared.path_helper import UniversalFileHandler

_WORD_PATTERN = re.compile(r"[A-Za-z0-9\u4e00-\u9fff_']+")
_HEADING_PATTERN = re.compile(r"^\s{0,3}#{1,6}\s+")


@dataclass(frozen=True, slots=True)
class ChunkingConfig:
    """Chunking thresholds for semantic-first retrieval."""

    min_words: int = 80
    target_words: int = 160
    fallback_words: int = 260
    fallback_overlap_words: int = 40


@dataclass(frozen=True, slots=True)
class RetrievalChunk:
    """Single retrieval chunk with metadata."""

    content: str
    source: str
    metadata: dict[str, Any] = field(default_factory=dict)
    word_count: int = 0


def _word_count(text: str) -> int:
    return len(_WORD_PATTERN.findall(text))


def _normalize_text(text: str) -> str:
    return re.sub(r"\s+", " ", text.strip())


def _strip_html(text: str) -> str:
    if "<" not in text:
        return text
    cleaned = re.sub(r"<(script|style)[^>]*>.*?</\1>", " ", text, flags=re.S | re.I)
    cleaned = re.sub(r"<br\s*/?>", "\n", cleaned, flags=re.I)
    cleaned = re.sub(r"</p\s*>", "\n\n", cleaned, flags=re.I)
    cleaned = re.sub(r"</div\s*>", "\n\n", cleaned, flags=re.I)
    cleaned = re.sub(r"<[^>]+>", " ", cleaned)
    return html.unescape(cleaned)


def _split_semantic_blocks(text: str) -> list[str]:
    normalized = text.replace("\r\n", "\n").strip()
    if not normalized:
        return []
    blocks: list[str] = []
    current: list[str] = []

    def flush() -> None:
        nonlocal current
        block = "\n".join(current).strip()
        if block:
            blocks.append(block)
        current = []

    for line in normalized.splitlines():
        stripped = line.rstrip()
        if not stripped:
            flush()
            continue
        if _HEADING_PATTERN.match(stripped) and current:
            flush()
        current.append(stripped)

    flush()
    if not blocks:
        blocks = [normalized]
    return blocks


def _split_fixed_windows(text: str, window_words: int, overlap_words: int) -> list[str]:
    words = _WORD_PATTERN.findall(text)
    if not words:
        return []
    if len(words) <= window_words:
        return [" ".join(words)]

    chunks: list[str] = []
    step = max(1, window_words - overlap_words)
    start = 0
    while start < len(words):
        end = min(len(words), start + window_words)
        chunks.append(" ".join(words[start:end]).strip())
        if end >= len(words):
            break
        start += step
    return [chunk for chunk in chunks if chunk]


def _merge_blocks(blocks: list[str], config: ChunkingConfig) -> list[str]:
    merged: list[str] = []
    buffer: list[str] = []
    buffer_words = 0

    def flush_buffer() -> None:
        nonlocal buffer, buffer_words
        if not buffer:
            return
        merged.append("\n\n".join(buffer).strip())
        buffer = []
        buffer_words = 0

    for block in blocks:
        block_words = _word_count(block)
        if block_words >= config.fallback_words:
            flush_buffer()
            merged.extend(_split_fixed_windows(block, config.fallback_words, config.fallback_overlap_words))
            continue

        buffer.append(block)
        buffer_words += block_words
        if buffer_words >= config.target_words:
            flush_buffer()
        elif buffer_words >= config.min_words:
            continue

    flush_buffer()

    if len(merged) <= 1:
        return merged

    compacted: list[str] = []
    for chunk in merged:
        if not compacted:
            compacted.append(chunk)
            continue
        if _word_count(compacted[-1]) < config.min_words:
            compacted[-1] = f"{compacted[-1]}\n\n{chunk}".strip()
            if _word_count(compacted[-1]) >= config.min_words:
                continue
        else:
            compacted.append(chunk)

    return compacted


def chunk_text_with_floor(
    text: str,
    source: str,
    metadata: dict[str, Any] | None = None,
    config: ChunkingConfig | None = None,
) -> list[RetrievalChunk]:
    """Chunk text semantically with a minimum-word floor and fixed-window fallback."""
    config = config or ChunkingConfig()
    clean_text = _normalize_text(_strip_html(text))
    if not clean_text:
        return []

    semantic_blocks = _split_semantic_blocks(clean_text)
    merged_blocks = _merge_blocks(semantic_blocks, config)
    if not merged_blocks:
        merged_blocks = _split_fixed_windows(clean_text, config.fallback_words, config.fallback_overlap_words)

    chunks: list[RetrievalChunk] = []
    for index, block in enumerate(merged_blocks):
        block_text = _normalize_text(block)
        if not block_text:
            continue
        chunks.append(
            RetrievalChunk(
                content=block_text,
                source=source,
                metadata={**(metadata or {}), "chunk_index": index},
                word_count=_word_count(block_text),
            )
        )

    if len(chunks) > 1 and chunks[-1].word_count < config.min_words:
        previous = chunks[-2]
        tail = chunks[-1]
        merged_text = f"{previous.content}\n\n{tail.content}".strip()
        chunks[-2] = RetrievalChunk(
            content=merged_text,
            source=previous.source,
            metadata=previous.metadata,
            word_count=_word_count(merged_text),
        )
        chunks.pop()

    return chunks


MAX_NOTE_READ_BYTES = 256 * 1024


def _read_text_file_bounded(path: str, max_bytes: int | None = None) -> tuple[str, bool]:
    """Read a note file up to `MAX_NOTE_READ_BYTES` through a bounded byte range."""
    limit = MAX_NOTE_READ_BYTES if max_bytes is None else max_bytes
    data = b"".join(UniversalFileHandler.read_range(path, 0, limit))
    truncated = len(data) > limit
    if truncated:
        data = data[:limit]
    if not data:
        return "", False
    return data.decode("utf-8", errors="replace"), truncated


def _load_note_content_details(task_dir: str) -> tuple[str, bool]:
    for relative_path in ("note.md", "note.html"):
        path = os.path.join(task_dir, relative_path)
        content, truncated = _read_text_file_bounded(path)
        if content:
            return content, truncated
    return "", False


def _score_chunk(chunk: RetrievalChunk, terms: list[str], quoted_context: str | None) -> float:
    score = 6.0 if chunk.source == "note" else 1.0
    if not terms:
        return score

    token_counts = Counter(_WORD_PATTERN.findall(chunk.content.lower()))
    score += sum(min(4.0, token_counts.get(term, 0) * 1.5) for term in set(terms))

    if chunk.source == "note" and quoted_context:
        quoted_terms = set(_WORD_PATTERN.findall(quoted_context.lower()))
        score += len(quoted_terms & set(token_counts)) * 2.0
    return score
