"""Sidecar storage for note highlights.

Highlights live next to the note in ``note_highlights.json`` (``{ "highlights": [...] }``), so
the Markdown note body keeps only its content and every exported note stays clean. Each entry
anchors a quote with its UTF-16 offset in the rendered note text; deleting the note removes the
sidecar with the task folder.
"""

from __future__ import annotations

import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import UTC, datetime
from typing import Literal

from pydantic import BaseModel, Field, TypeAdapter, field_validator

from app.kernel.artifacts import Artifact, get_artifact_store, workspace_for_task_folder
from app.kernel.projection_locks import workspace_owner_task
from app.notes import highlight_undo, note_helpers
from app.notes.note_helpers import MAX_NOTE_CONTENT_LENGTH, _get_task_lock
from app.persistence.locking import named_lock
from app.shared.logger import get_logger
from app.shared.path_helper import UniversalFileHandler

logger = get_logger(__name__)

NOTE_HIGHLIGHTS_FILE = "note_highlights.json"
MAX_NOTE_HIGHLIGHTS = 2000
MAX_QUOTE_LENGTH = 2000
MAX_ANCHOR_CONTEXT_LENGTH = 32
MAX_HIGHLIGHT_ID_LENGTH = 64
HighlightColor = Literal["yellow", "green", "blue", "pink", "purple"]


class HighlightPassage(BaseModel):
    quote: str = Field(..., min_length=1, max_length=MAX_QUOTE_LENGTH)
    start: int = Field(..., ge=0, le=MAX_NOTE_CONTENT_LENGTH)
    prefix: str = Field(default="", max_length=MAX_ANCHOR_CONTEXT_LENGTH)
    suffix: str = Field(default="", max_length=MAX_ANCHOR_CONTEXT_LENGTH)

    @field_validator("quote")
    @classmethod
    def quote_has_text(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("quote must contain text")
        return value


class NoteHighlight(HighlightPassage):
    id: str
    color: HighlightColor
    group_id: str | None = None
    revision: str | None = None
    created_at: str


class NoteHighlightsDocument(BaseModel):
    highlights: list[NoteHighlight] = Field(default_factory=list)


class NoteNotFoundError(LookupError):
    """The note does not exist for the user."""


class HighlightNotFoundError(LookupError):
    """No highlight with that id exists for the note."""


class HighlightLimitError(ValueError):
    """The note already stores the maximum number of highlights."""


class HighlightChangeResult(BaseModel):
    highlights: list[NoteHighlight]
    undo_group_id: str | None


class HighlightUpdateResult(HighlightChangeResult):
    highlight: NoteHighlight


class HighlightCreateResult(HighlightUpdateResult):
    """The created highlight with the persisted list after overlapping records were replaced."""

    replaced_ids: list[str]


class HighlightUndoResult(BaseModel):
    highlights: list[NoteHighlight]
    undone: bool


class HighlightAnchorUpdate(BaseModel):
    """One complete relocated anchor written by a batch update."""

    id: str = Field(..., min_length=1, max_length=MAX_HIGHLIGHT_ID_LENGTH)
    start: int = Field(..., ge=0, le=MAX_NOTE_CONTENT_LENGTH)
    prefix: str = Field(..., max_length=MAX_ANCHOR_CONTEXT_LENGTH)
    suffix: str = Field(..., max_length=MAX_ANCHOR_CONTEXT_LENGTH)


class HighlightAnchorsResult(BaseModel):
    """The persisted list after one batch anchor update and the ids that no longer exist."""

    highlights: list[NoteHighlight]
    skipped_ids: list[str]


class HighlightStorageError(RuntimeError):
    """The highlight sidecar could not be read or written."""


def highlights_path(username: str, task_id: str) -> str:
    return f"{note_helpers.resolve_user_task_folder(username, task_id)}/{NOTE_HIGHLIGHTS_FILE}"


def _iso_now() -> str:
    return datetime.now(UTC).isoformat().replace("+00:00", "Z")


def _utf16_length(text: str) -> int:
    return len(text.encode("utf-16-le")) // 2


def _overlaps(left: dict, right: dict) -> bool:
    return (
        left["start"] < right["start"] + _utf16_length(right["quote"])
        and right["start"] < left["start"] + _utf16_length(left["quote"])
    )


NOTE_HIGHLIGHT_TRACK = highlight_undo.HighlightTrack(
    kind="note.highlights",
    position_fields=frozenset({"start", "prefix", "suffix"}),
    overlaps=_overlaps,
    snapshot=TypeAdapter(list[NoteHighlight]),
)


def _utf16_slice(text: str, start: int, end: int) -> str:
    if start >= end:
        return ""
    data = text.encode("utf-16-le")
    return data[start * 2 : end * 2].decode("utf-16-le", errors="ignore")


def _left_context(text: str) -> str:
    return text[-MAX_ANCHOR_CONTEXT_LENGTH:]


def _right_context(text: str) -> str:
    return text[:MAX_ANCHOR_CONTEXT_LENGTH]


def _fragment_highlight(
    highlight: NoteHighlight,
    raw_start: int,
    raw_end: int,
) -> NoteHighlight | None:
    raw_quote = _utf16_slice(highlight.quote, raw_start, raw_end)
    left_stripped = raw_quote.lstrip()
    leading_units = _utf16_length(raw_quote) - _utf16_length(left_stripped)
    stripped = left_stripped.rstrip()
    if not stripped:
        return None
    trimmed_units = _utf16_length(stripped)
    end_offset = raw_start + leading_units + trimmed_units
    before_quote = _utf16_slice(highlight.quote, 0, raw_start + leading_units)
    after_quote = _utf16_slice(highlight.quote, end_offset, _utf16_length(highlight.quote))
    return highlight.model_copy(
        update={
            "id": uuid.uuid4().hex,
            "quote": stripped,
            "start": highlight.start + raw_start + leading_units,
            "prefix": _left_context(highlight.prefix + before_quote),
            "suffix": _right_context(after_quote + highlight.suffix),
        }
    )


def _split_overlapping_highlight(
    highlight: NoteHighlight,
    new_start: int,
    new_end: int,
) -> list[NoteHighlight]:
    old_start = highlight.start
    old_end = old_start + _utf16_length(highlight.quote)
    pieces: list[NoteHighlight] = []
    if old_start < new_start:
        left_end = min(old_end, new_start)
        left = _fragment_highlight(highlight, 0, left_end - old_start)
        if left:
            pieces.append(left)
    if new_end < old_end:
        right_start = max(old_start, new_end)
        right = _fragment_highlight(highlight, right_start - old_start, old_end - old_start)
        if right:
            pieces.append(right)
    return pieces


def _read_highlights(username: str, task_id: str) -> list[NoteHighlight]:
    path = highlights_path(username, task_id)
    strict = note_helpers._use_object_storage()
    try:
        raw = UniversalFileHandler.read_file(path, strict=strict)
        if raw is None:
            if not strict and UniversalFileHandler.exists(path):
                raise HighlightStorageError("The stored highlights could not be read")
            return []
        document = NoteHighlightsDocument.model_validate_json(raw)
    except HighlightStorageError:
        raise
    except Exception as exc:
        logger.warning(
            "Unreadable note highlights file",
            extra={
                "event_domain": "notes",
                "event_action": "highlights_read",
                "event_outcome": "failure",
                "fields": {"username": username, "task_id": task_id},
            },
        )
        raise HighlightStorageError("The stored highlights could not be read") from exc
    return document.highlights


def _write_highlights(username: str, task_id: str, highlights: list[NoteHighlight]) -> None:
    payload = NoteHighlightsDocument(highlights=highlights).model_dump_json()
    try:
        written = UniversalFileHandler.write_file(
            highlights_path(username, task_id),
            payload,
            require_s3_sync=note_helpers._use_object_storage(),
            sync_search_index=False,
            content_type="application/json",
        )
    except Exception as exc:
        raise HighlightStorageError("Failed to store highlights") from exc
    if not written:
        raise HighlightStorageError("Failed to store highlights")


def require_note(username: str, task_id: str) -> None:
    from app.notes.note_store import task_exists

    if not task_exists(username, task_id):
        raise NoteNotFoundError("Note not found")


@contextmanager
def note_lock(username: str, task_id: str) -> Iterator[None]:
    """The lock shared by note saves, purges and every sidecar write of this note."""
    from app.notes.note_store import NOTE_LOCK_TIMEOUT_SECONDS

    with _get_task_lock(username, task_id), named_lock(
        f"note:{username}:{task_id}", timeout=NOTE_LOCK_TIMEOUT_SECONDS
    ):
        yield


@contextmanager
def locked_note(username: str, task_id: str) -> Iterator[None]:
    """Serialize a sidecar read-modify-write with every note save and purge of this existing note."""
    with note_lock(username, task_id):
        require_note(username, task_id)
        yield


def _workspace(username: str, task_id: str) -> str:
    return workspace_for_task_folder(note_helpers.resolve_user_task_folder(username, task_id))


def _check_highlight_limit(count: int) -> None:
    if count > MAX_NOTE_HIGHLIGHTS:
        raise HighlightLimitError(f"A note can store at most {MAX_NOTE_HIGHLIGHTS} highlights")


def _save_change(
    username: str, task_id: str, before: list[NoteHighlight], after: list[NoteHighlight]
) -> str | None:
    if before == after:
        return None
    try:
        group_id = highlight_undo.record_change(
            _workspace(username, task_id),
            NOTE_HIGHLIGHT_TRACK,
            [item.model_dump() for item in before],
            [item.model_dump() for item in after],
            username=username,
        )
    except Exception as exc:
        raise HighlightStorageError("Failed to store highlights") from exc
    _write_highlights(username, task_id, after)
    return group_id


def _rewind_owner(workspace: str) -> tuple[str, str]:
    owner = workspace_owner_task(workspace)
    if owner is None:
        raise HighlightStorageError("Invalid note highlights workspace")
    return owner


def rewind_lock(workspace: str):
    return note_lock(*_rewind_owner(workspace))


def apply_rewind(workspace: str, artifact: Artifact) -> None:
    document = NoteHighlightsDocument(highlights=get_artifact_store().read_json(artifact))
    _write_highlights(*_rewind_owner(workspace), document.highlights)


def list_highlights(username: str, task_id: str) -> list[NoteHighlight]:
    require_note(username, task_id)
    return _read_highlights(username, task_id)


def create_highlight(
    username: str,
    task_id: str,
    *,
    color: HighlightColor,
    passages: list[HighlightPassage],
) -> HighlightCreateResult:
    group_id = uuid.uuid4().hex if len(passages) > 1 else None
    created_at = _iso_now()
    created = [
        NoteHighlight(
            id=uuid.uuid4().hex,
            color=color,
            quote=passage.quote,
            start=passage.start,
            prefix=passage.prefix,
            suffix=passage.suffix,
            group_id=group_id,
            created_at=created_at,
        )
        for passage in passages
    ]
    with locked_note(username, task_id):
        highlights = _read_highlights(username, task_id)
        original_ids = [highlight.id for highlight in highlights]
        remaining = list(highlights)
        for passage in passages:
            new_start = passage.start
            new_end = new_start + _utf16_length(passage.quote)
            updated: list[NoteHighlight] = []
            for highlight in remaining:
                old_end = highlight.start + _utf16_length(highlight.quote)
                if highlight.start < new_end and new_start < old_end:
                    updated.extend(_split_overlapping_highlight(highlight, new_start, new_end))
                else:
                    updated.append(highlight)
            remaining = updated
        remaining.extend(created)
        _check_highlight_limit(len(remaining))
        remaining_ids = {highlight.id for highlight in remaining}
        replaced_ids = [highlight_id for highlight_id in original_ids if highlight_id not in remaining_ids]
        undo_group_id = _save_change(username, task_id, highlights, remaining)
        return HighlightCreateResult(
            highlight=created[0], highlights=remaining, replaced_ids=replaced_ids, undo_group_id=undo_group_id
        )


def update_highlight(
    username: str,
    task_id: str,
    highlight_id: str,
    *,
    color: HighlightColor | None = None,
    start: int | None = None,
    prefix: str | None = None,
    suffix: str | None = None,
) -> HighlightUpdateResult:
    anchor_updates: dict[str, object] = {}
    if start is not None:
        anchor_updates["start"] = start
    if prefix is not None:
        anchor_updates["prefix"] = prefix
    if suffix is not None:
        anchor_updates["suffix"] = suffix
    with locked_note(username, task_id):
        highlights = _read_highlights(username, task_id)
        target = next((highlight for highlight in highlights if highlight.id == highlight_id), None)
        if target is None:
            raise HighlightNotFoundError("Highlight not found")
        revision = None
        after = []
        updated = target
        for highlight in highlights:
            same_group = target.group_id is not None and highlight.group_id == target.group_id
            changes = anchor_updates.copy() if highlight is target else {}
            if color is not None and highlight.color != color and (highlight is target or same_group):
                # A later edit can return to the same color while keeping the original id.
                revision = revision or uuid.uuid4().hex
                changes.update(color=color, revision=revision)
            item = highlight.model_copy(update=changes) if changes else highlight
            if highlight is target:
                updated = item
            after.append(item)
        if color is None:
            _write_highlights(username, task_id, after)
            undo_group_id = None
        else:
            undo_group_id = _save_change(username, task_id, highlights, after)
        return HighlightUpdateResult(highlight=updated, highlights=after, undo_group_id=undo_group_id)


def update_highlight_anchors(
    username: str,
    task_id: str,
    updates: list[HighlightAnchorUpdate],
) -> HighlightAnchorsResult:
    with locked_note(username, task_id):
        highlights = _read_highlights(username, task_id)
        index_by_id = {highlight.id: index for index, highlight in enumerate(highlights)}
        skipped_ids: list[str] = []
        changed = False
        for update in updates:
            index = index_by_id.get(update.id)
            if index is None:
                if update.id not in skipped_ids:
                    skipped_ids.append(update.id)
                continue
            highlights[index] = highlights[index].model_copy(
                update={
                    "start": update.start,
                    "prefix": update.prefix,
                    "suffix": update.suffix,
                }
            )
            changed = True
        if changed:
            _write_highlights(username, task_id, highlights)
        return HighlightAnchorsResult(highlights=highlights, skipped_ids=skipped_ids)


def delete_highlights(username: str, task_id: str, ids: list[str]) -> HighlightChangeResult:
    with locked_note(username, task_id):
        highlights = _read_highlights(username, task_id)
        selected = set(ids)
        groups = {h.group_id for h in highlights if h.id in selected and h.group_id is not None}
        remaining = [h for h in highlights if h.id not in selected and h.group_id not in groups]
        undo_group_id = _save_change(username, task_id, highlights, remaining)
        return HighlightChangeResult(highlights=remaining, undo_group_id=undo_group_id)


def undo_highlights(username: str, task_id: str, group_id: str) -> HighlightUndoResult:
    with locked_note(username, task_id):
        current = _read_highlights(username, task_id)
        restored = highlight_undo.undo_change(
            _workspace(username, task_id), NOTE_HIGHLIGHT_TRACK, group_id, [h.model_dump() for h in current]
        )
        if restored is None:
            return HighlightUndoResult(highlights=current, undone=False)
        _check_highlight_limit(len(restored))
        after = NoteHighlightsDocument.model_validate({"highlights": restored}).highlights
        _save_change(username, task_id, current, after)
        return HighlightUndoResult(highlights=after, undone=True)
