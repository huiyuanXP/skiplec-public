"""Multi-note and course chat scope resolution and bounded context construction."""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass, field

from app.auth.dependencies import CurrentUser
from app.chat.attachments import LoadedAttachment
from app.chat.retrieval import (
    _WORD_PATTERN,
    RetrievalChunk,
    _load_note_content_details,
    _score_chunk,
    chunk_text_with_floor,
)
from app.chat.schemas import ChatSourceScope, UsedSource
from app.notes import routes as notes_routes
from app.notes.course_store import get_course_store
from app.notes.note_helpers import NoteItem
from app.shared.user_paths import resolve_user_task_folder

SCOPE_CONTEXT_BUDGET_CHARS = 12000
MAX_SCOPE_EXPANDED_NOTES = 100


class ScopeAccessError(Exception):
    """A requested note or course is missing, trashed or owned by another user."""

    def __init__(self, detail: str, status_code: int = 404) -> None:
        super().__init__(detail)
        self.detail = detail
        self.status_code = status_code


@dataclass(frozen=True)
class ScopeNote:
    id: str
    label: str
    course_id: str | None = None


@dataclass(frozen=True)
class ScopeCourse:
    id: str
    name: str


@dataclass(frozen=True)
class ScopeResolution:
    notes: list[ScopeNote] = field(default_factory=list)
    courses: list[ScopeCourse] = field(default_factory=list)
    truncated_course_ids: tuple[str, ...] = ()


@dataclass(frozen=True)
class ScopeContext:
    summary: str
    used_sources: list[UsedSource] = field(default_factory=list)
    truncated: bool = False


@dataclass
class _Source:
    kind: str
    note: ScopeNote | None
    attachment: LoadedAttachment | None
    header: str
    chunks: list[RetrievalChunk]
    pre_truncated: bool = False


def _note_label(note) -> str:
    return str(note.display_name or note.file_name or note.task_id)


def _scope_terms(user_message: str, quoted_context: str | None) -> list[str]:
    combined = f"{user_message or ''}\n{quoted_context or ''}".lower()
    return [term for term in _WORD_PATTERN.findall(combined) if len(term) > 1]


def _title_score(label: str, terms: Sequence[str]) -> int:
    lower = label.lower()
    return sum(1 for term in terms if term in lower)


def validate_source_scope(
    current_user: CurrentUser,
    scope: ChatSourceScope,
    *,
    query: str = "",
) -> ScopeResolution:
    """Validate ownership of every requested note and course and expand courses into their live notes."""
    clerk_user_id = current_user.clerk_user_id
    note_items: list[NoteItem] | None = None

    def _items() -> list[NoteItem]:
        nonlocal note_items
        if note_items is None:
            note_items = notes_routes.list_user_notes(current_user)
        return note_items

    items = _items()
    item_map = {item.task_id: item for item in items}
    missing_note_ids = [note_id for note_id in scope.note_ids if note_id not in item_map]

    course_store = get_course_store()
    missing_course_ids = [
        course_id for course_id in scope.course_ids if not course_store.course_exists(clerk_user_id, course_id)
    ]
    if missing_note_ids or missing_course_ids:
        parts: list[str] = []
        if missing_note_ids:
            parts.append(f"Note not found: {', '.join(missing_note_ids)}")
        if missing_course_ids:
            parts.append(f"Course not found: {', '.join(missing_course_ids)}")
        raise ScopeAccessError("; ".join(parts))

    explicit_notes: list[ScopeNote] = []
    for note_id in scope.note_ids:
        item = item_map[note_id]
        explicit_notes.append(
            ScopeNote(
                id=note_id,
                label=_note_label(item),
                course_id=item.course_id,
            )
        )

    course_names: dict[str, str] | None = None
    courses: list[ScopeCourse] = []
    for course_id in scope.course_ids:
        if course_names is None:
            course_names = {course.id: course.name for course in course_store.list_courses(clerk_user_id)}
        courses.append(ScopeCourse(id=course_id, name=course_names.get(course_id, course_id)))

    notes: list[ScopeNote] = []
    seen: set[str] = set()
    for note in explicit_notes:
        if note.id not in seen:
            seen.add(note.id)
            notes.append(note)

    items_by_course: dict[str, list[tuple[int, NoteItem]]] = {}
    for index, item in enumerate(items):
        item_course_id = item.course_id
        if item_course_id:
            items_by_course.setdefault(item_course_id, []).append((index, item))

    terms = _scope_terms(query, None)
    remaining = max(0, MAX_SCOPE_EXPANDED_NOTES - len(notes))
    truncated_courses: set[str] = set()
    for course in courses:
        candidates = [
            (index, item)
            for index, item in items_by_course.get(course.id, [])
            if item.task_id not in seen
        ]
        if not candidates:
            continue
        if len(candidates) > remaining:
            truncated_courses.add(course.id)
        if remaining <= 0:
            continue
        ranked = (
            sorted(candidates, key=lambda pair: (-_title_score(_note_label(pair[1]), terms), pair[0]))
            if terms
            else candidates
        )
        for _index, item in ranked[:remaining]:
            if item.task_id in seen:
                continue
            seen.add(item.task_id)
            notes.append(ScopeNote(id=item.task_id, label=_note_label(item), course_id=course.id))
            remaining -= 1

    return ScopeResolution(
        notes=notes,
        courses=courses,
        truncated_course_ids=tuple(sorted(truncated_courses)),
    )


def _note_chunks(username: str, note: ScopeNote) -> tuple[list[RetrievalChunk], bool]:
    try:
        task_dir = resolve_user_task_folder(username, note.id)
    except ValueError:
        return [], False
    content, truncated = _load_note_content_details(task_dir)
    if not content:
        return [], truncated
    metadata: dict[str, object] = {"task_id": note.id, "label": note.label}
    if note.course_id:
        metadata["course_id"] = note.course_id
    return chunk_text_with_floor(content, source="note", metadata=metadata), truncated


def _attachment_chunks(loaded: LoadedAttachment) -> list[RetrievalChunk]:
    text = loaded.text or ""
    if not text.strip():
        return []
    return chunk_text_with_floor(
        text,
        source="attachment",
        metadata={"attachment_id": loaded.id, "label": loaded.name},
    )


def build_scope_context(
    *,
    username: str,
    notes: Sequence[ScopeNote],
    courses: Sequence[ScopeCourse],
    attachments: Sequence[LoadedAttachment],
    user_message: str,
    quoted_context: str | None = None,
    budget_chars: int = SCOPE_CONTEXT_BUDGET_CHARS,
    image_attachment_ids: Sequence[str] = (),
    truncated_course_ids: Sequence[str] = (),
    pre_truncated: bool = False,
) -> ScopeContext:
    """Rank selected note and attachment chunks and fill a bounded context block."""
    if budget_chars <= 0:
        return ScopeContext(
            summary="",
            used_sources=[],
            truncated=pre_truncated or bool(truncated_course_ids),
        )

    sources: list[_Source] = []
    note_truncated_any = False
    for note in notes:
        chunks, note_truncated = _note_chunks(username, note)
        note_truncated_any = note_truncated_any or note_truncated
        if chunks:
            sources.append(
                _Source(
                    kind="note",
                    note=note,
                    attachment=None,
                    header=f'[Source: note "{note.label}" | id={note.id}]',
                    chunks=chunks,
                    pre_truncated=note_truncated,
                )
            )
    for loaded in attachments:
        chunks = _attachment_chunks(loaded)
        if chunks:
            sources.append(
                _Source(
                    kind="attachment",
                    note=None,
                    attachment=loaded,
                    header=f'[Attachment: "{loaded.name}" ({loaded.kind})]',
                    chunks=chunks,
                    pre_truncated=loaded.text_truncated,
                )
            )

    terms = _scope_terms(user_message, quoted_context)
    scored: list[tuple[float, int, int, RetrievalChunk]] = []
    for source_index, source in enumerate(sources):
        for chunk in source.chunks:
            chunk_index = int(chunk.metadata.get("chunk_index", 0))
            score = _score_chunk(chunk, terms, quoted_context)
            scored.append((score, source_index, chunk_index, chunk))
    scored.sort(key=lambda item: (-item[0], item[1], item[2]))

    blocks: list[str] = []
    remaining = budget_chars
    used_counts: dict[int, int] = {}
    partial_sources: set[int] = set()
    stopped = False

    for _score, source_index, _chunk_index, chunk in scored:
        source = sources[source_index]
        separator = 2 if blocks else 0
        available = remaining - separator
        if available <= 0:
            stopped = True
            break
        block = f"{source.header}\n{chunk.content}"
        if len(block) <= available:
            blocks.append(block)
            remaining -= separator + len(block)
            used_counts[source_index] = used_counts.get(source_index, 0) + 1
            continue
        prefix_length = available - len(source.header) - 1
        if prefix_length > 0:
            prefix = chunk.content[:prefix_length]
            blocks.append(f"{source.header}\n{prefix}")
            remaining -= separator + len(source.header) + 1 + len(prefix)
            used_counts[source_index] = used_counts.get(source_index, 0) + 1
            partial_sources.add(source_index)
        stopped = True
        break

    total_chunks = [len(source.chunks) for source in sources]
    truncated_course_set = set(truncated_course_ids)

    def _source_truncated(index: int) -> bool:
        return (
            index in partial_sources
            or used_counts.get(index, 0) < total_chunks[index]
            or sources[index].pre_truncated
        )

    truncated_any = (
        pre_truncated
        or note_truncated_any
        or stopped
        or bool(truncated_course_set)
        or any(_source_truncated(index) for index in range(len(sources)))
    )

    used_sources: list[UsedSource] = []
    for course in courses:
        contributing = [
            index
            for index, source in enumerate(sources)
            if source.kind == "note"
            and source.note is not None
            and source.note.course_id == course.id
            and used_counts.get(index, 0) > 0
        ]
        if not contributing:
            continue
        used_sources.append(
            UsedSource(
                kind="course",
                id=course.id,
                label=course.name,
                course_id=course.id,
                chunks=sum(used_counts[index] for index in contributing),
                truncated=course.id in truncated_course_set
                or any(_source_truncated(index) for index in contributing),
            )
        )

    for index, source in enumerate(sources):
        used = used_counts.get(index, 0)
        if not used:
            continue
        if source.kind == "note" and source.note is not None:
            note = source.note
            used_sources.append(
                UsedSource(
                    kind="note",
                    id=note.id,
                    label=note.label,
                    task_id=note.id,
                    course_id=note.course_id,
                    chunks=used,
                    truncated=_source_truncated(index),
                )
            )
        elif source.attachment is not None:
            loaded = source.attachment
            used_sources.append(
                UsedSource(
                    kind="attachment",
                    id=loaded.id,
                    label=loaded.name,
                    chunks=used,
                    truncated=_source_truncated(index),
                )
            )

    image_ids = set(image_attachment_ids)
    for loaded in attachments:
        if loaded.kind == "image" and loaded.id in image_ids:
            used_sources.append(
                UsedSource(
                    kind="attachment",
                    id=loaded.id,
                    label=loaded.name,
                    chunks=0,
                    truncated=False,
                )
            )

    return ScopeContext(
        summary="\n\n".join(blocks),
        used_sources=used_sources,
        truncated=truncated_any,
    )
