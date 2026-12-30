"""Merge a reading report and place each read by the same rules as a quiz set."""

from __future__ import annotations

import hashlib
import json
from collections import defaultdict
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, replace
from datetime import datetime

from app.learning.chapters import MAX_CHAPTERS, Chapter
from app.learning.legacy_digests import UpgradedOrigin, is_legacy, legacy_title
from app.learning.progress_store import (
    ChapterRecord,
    NoteProgressRecord,
    NoteProgressState,
    ReadRecord,
    from_permille,
    to_permille,
)
from app.learning.quiz_placement import kept_outline, outline_of, place
from app.learning.quiz_store import Outline


@dataclass(frozen=True)
class ReadBatch:
    """Reads measured on one text. A fraction-only report may omit its chapter identity."""

    note_digest: str | None
    chapter_count: int | None
    reads: Mapping[int, float]


@dataclass(frozen=True)
class NoteStructure:
    """The chapter structure the server just derived from the note text."""

    note_digest: str
    chapters: tuple[Chapter, ...]
    # Aligned with `chapters`.
    point_ids: tuple[tuple[str, ...], ...]
    linked_at: datetime
    # Rows without a note digest need the chapters at their original link time.
    baseline: tuple[Chapter, ...] | None = None


def note_digest(text: str) -> str:
    """The digest of a Markdown note; the browser hashes the same Markdown the same way."""
    return hashlib.sha256(text.encode("utf-8", "surrogatepass")).hexdigest()


def chapters_digest(chapters: Sequence[Chapter], *, legacy: bool = False) -> str:
    """Identify unchanged chapters including images, which the placement outline omits."""
    parts = [(legacy_title(chapter) if legacy else chapter.title, chapter.text) for chapter in chapters]
    tail = chapters[-1].unlisted if chapters else ""
    return note_digest(json.dumps((parts, tail), ensure_ascii=False, separators=(",", ":")))


@dataclass(frozen=True)
class _ProgressItem:
    id: str
    chapter_index: int | None
    chapter_digest: str
    placed_title: str
    placed_digest: str
    placed_outline: Outline


def _fraction(value: float) -> float:
    return from_permille(to_permille(value))


def _with_reads(state: NoteProgressState, reads: tuple[ReadRecord, ...]) -> NoteProgressState:
    by_chapter: dict[int, list[ReadRecord]] = defaultdict(list)
    for read in reads:
        if read.chapter_index is not None:
            by_chapter[read.chapter_index].append(read)
    chapters = tuple(
        replace(
            chapter,
            read_fraction=max((r.read_fraction for r in by_chapter[chapter.index]), default=0.0),
            manual_complete=any(r.manual_complete for r in by_chapter[chapter.index]),
        )
        for chapter in state.chapters
    )
    return replace(state, reads=reads, chapters=chapters)


def matches_chapters(
    state: NoteProgressState | NoteProgressRecord, digest: str | None, chapter_count: int | None
) -> bool:
    # The same Markdown can yield different heading counts in the browser and on the server.
    return digest == state.note_digest and chapter_count == len(state.chapters)


def _record(
    state: NoteProgressState, batches: Sequence[ReadBatch] = (), *, mark: int | None = None
) -> NoteProgressState:
    values: dict[int, float] = {}
    for batch in batches:
        if not matches_chapters(state, batch.note_digest, batch.chapter_count):
            continue
        for index, fraction in batch.reads.items():
            if 0 <= index < len(state.chapters):
                value = _fraction(fraction)
                if value > values.get(index, 0.0):
                    values[index] = value
    if mark is not None:
        values[mark] = 0.0
    if not values:
        return state

    reads = list(state.reads)
    positions: dict[int, list[int]] = defaultdict(list)
    for pos, read in enumerate(reads):
        if read.chapter_index is not None:
            positions[read.chapter_index].append(pos)
    for index, value in values.items():
        digest = state.outline[index].digest if index < len(state.outline) else ""
        candidates = positions[index]
        target = next((p for p in candidates if reads[p].origin_digest == digest), None)
        if target is None and len(candidates) == 1:
            target = candidates[0]
        if target is None:
            no = reads[-1].no + 1 if reads else 0
            reads.append(ReadRecord(no, index, digest, value, index == mark))
            continue
        read = reads[target]
        if index == mark:
            reads[target] = replace(read, manual_complete=True)
        elif value > read.read_fraction:
            reads[target] = replace(read, read_fraction=value)
    return _with_reads(state, tuple(reads))


def _with_baseline(state: NoteProgressState, baseline: tuple[Chapter, ...] | None) -> NoteProgressState:
    if baseline is None or [legacy_title(c) for c in baseline] != [c.title for c in state.chapters]:
        # Even a residual origin could reclaim a chapter through text restoration.
        reads = tuple(replace(read, origin_digest="", digest="", outline=()) for read in state.reads)
        return replace(state, reads=reads, outline=(), chapters_digest="")
    outline = outline_of(baseline)
    reads = tuple(
        replace(read, origin_digest=outline[read.chapter_index].digest)
        if not read.origin_digest and read.chapter_index is not None and 0 <= read.chapter_index < len(baseline)
        else read
        for read in state.reads
    )
    return replace(state, reads=reads, outline=outline, chapters_digest=chapters_digest(baseline))


def _item(state: NoteProgressState, read: ReadRecord) -> _ProgressItem:
    key = str(read.no)
    index = read.chapter_index
    if index is None:
        return _ProgressItem(key, None, read.origin_digest, read.title, read.digest, read.outline)
    title = state.chapters[index].title if 0 <= index < len(state.chapters) else ""
    if not 0 <= index < min(len(state.outline), MAX_CHAPTERS):
        # A chapter outside the known outline has no reliable position to follow.
        return _ProgressItem(key, None, read.origin_digest, title, "", ())
    return _ProgressItem(key, index, read.origin_digest, title, state.outline[index].digest, state.outline)


def _place_reads(state: NoteProgressState, chapters: tuple[Chapter, ...]) -> tuple[ReadRecord, ...]:
    items = [_item(state, read) for read in state.reads]
    placements = place(items, chapters)
    reads = []
    for read in state.reads:
        target = placements[str(read.no)].place
        if isinstance(target, UpgradedOrigin):
            read = replace(read, origin_digest=target.digest)
        if target.index == read.chapter_index:
            reads.append(read)
        elif target.index is None:
            reads.append(
                replace(
                    read,
                    chapter_index=None,
                    title=target.title,
                    digest=target.digest,
                    outline=kept_outline(target.outline, {target.digest, read.origin_digest}),
                )
            )
        else:
            reads.append(replace(read, chapter_index=target.index, title="", digest="", outline=()))
    return tuple(reads)


def merge_report(
    state: NoteProgressState | None,
    *,
    furthest_fraction: float,
    batches: Sequence[ReadBatch],
    structure: NoteStructure | None,
) -> NoteProgressState:
    """Merge one reading report into the stored state; the same report twice changes nothing."""
    base = state or NoteProgressState()
    # Only the last batch measured the note-wide fraction, on its own version of the text.
    if batches and batches[-1].chapter_count is not None:
        latest = batches[-1]
        source = structure if structure and structure.note_digest == latest.note_digest else base
        if source.note_digest == latest.note_digest and len(source.chapters) != latest.chapter_count:
            furthest_fraction = 0.0
    furthest = max(base.furthest_fraction, _fraction(furthest_fraction))
    if structure is None:
        return _record(replace(base, furthest_fraction=furthest), batches)

    # A refreshed split of the same text is authoritative for its chapter indexes.
    if structure.note_digest != base.note_digest:
        base = _record(base, batches)

    if not base.note_digest:
        base = _with_baseline(base, structure.baseline)
    digest = chapters_digest(structure.chapters)
    outline = outline_of(structure.chapters)
    reads = base.reads
    legacy = bool(base.outline) and is_legacy(base.outline[0].digest)
    unchanged = digest == base.chapters_digest or (
        legacy and chapters_digest(structure.chapters, legacy=True) == base.chapters_digest
    )
    if reads and not unchanged:
        reads = _place_reads(base, structure.chapters)
    elif reads and legacy:
        # An unchanged split also identifies duplicate empty or image-only chapters by index.
        reads = tuple(
            replace(read, origin_digest=outline[index].digest)
            if (index := read.chapter_index) is not None and 0 <= index < min(len(outline), len(base.outline))
            and read.origin_digest == base.outline[index].digest
            else read
            for read in reads
        )

    current = NoteProgressState(
        furthest_fraction=furthest,
        chapters=tuple(
            ChapterRecord(index, chapter.title, 0.0, structure.point_ids[index])
            for index, chapter in enumerate(structure.chapters)
        ),
        linked_at=structure.linked_at,
        note_digest=structure.note_digest,
        outline=outline,
        chapters_digest=digest,
    )
    return _record(_with_reads(current, reads), batches)


def reset_reading(state: NoteProgressState | None) -> NoteProgressState | None:
    """Clear all reads while keeping the chapter structure."""
    return None if state is None else _with_reads(replace(state, furthest_fraction=0.0), ())


def set_complete(
    state: NoteProgressState | None, index: int, complete: bool, digest: str, chapter_count: int
) -> NoteProgressState | None:
    """Set or clear one chapter's manual completion mark; None when the state cannot hold it."""
    if state is None or not matches_chapters(state, digest, chapter_count) or not 0 <= index < len(state.chapters):
        return None
    if complete:
        return _record(state, mark=index)
    reads = tuple(
        replace(read, manual_complete=False) if read.chapter_index == index else read
        for read in state.reads
        if read.chapter_index != index or read.read_fraction > 0
    )
    return _with_reads(state, reads)
