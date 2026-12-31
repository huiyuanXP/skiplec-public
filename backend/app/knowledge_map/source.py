"""Where the map service reads notes from: the user's note list and the text of single notes.

Reads run in the caller's own storage namespace, so a task id that belongs to someone else
resolves to nothing.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Protocol

from app.auth.dependencies import CurrentUser
from app.kernel.note_source import NoteText, UserNoteSource
from app.learning.source_match import normalize_key
from app.notes import search_backfill, search_index
from app.notes.routes import list_user_notes

# The search index folds case but keeps full-width ASCII as written.
_FULL_WIDTH = {code: code + 0xFEE0 for code in range(0x21, 0x7F)}


@dataclass(frozen=True)
class NoteRef:
    """One entry of the user's note list, with what the learning order needs."""

    task_id: str
    course_id: str | None
    note_type: str
    sort_order: int
    mtime: float
    # The name the note list shows.
    title: str = ""


class NoteSource(Protocol):
    def list_notes(self) -> list[NoteRef]:
        """Every note of the user."""
        ...

    def read(self, task_id: str) -> NoteText | None:
        """The Markdown text of one note, or None when the user has no such note."""
        ...

    def candidates(self, term: str, limit: int) -> tuple[list[str], bool]:
        """Newest matching Markdown task ids and whether the index is ready."""
        ...


def lesson_order(notes: list[NoteRef]) -> list[NoteRef]:
    """Notes in the order they are learned.

    Notes the user arranged by hand (`sort_order` > 0) come first in that order; the rest follow,
    oldest first.
    """
    arranged = sorted((note for note in notes if note.sort_order > 0), key=lambda note: (note.sort_order, note.mtime))
    unarranged = sorted((note for note in notes if note.sort_order <= 0), key=lambda note: (note.mtime, note.task_id))
    return arranged + unarranged


def course_notes(notes: list[NoteRef], course_id: str) -> list[NoteRef]:
    """The Markdown notes of one course, in learning order."""
    return [note for note in lesson_order(notes) if note.course_id == course_id and note.note_type == "markdown"]


class UserNotes:
    """An unreadable note raises StorageReadError so every map reflects the whole requested scope."""

    def __init__(self, user: CurrentUser) -> None:
        self._user = user
        self._reader = UserNoteSource(user, strict=True)

    def list_notes(self) -> list[NoteRef]:
        return [
            NoteRef(
                item.task_id,
                item.course_id,
                item.note_type,
                item.sort_order,
                item.mtime,
                item.display_name or item.task_id,
            )
            for item in list_user_notes(self._user)
        ]

    def read(self, task_id: str) -> NoteText | None:
        return self._reader.note(task_id)

    def candidates(self, term: str, limit: int) -> tuple[list[str], bool]:
        ready, _, _ = search_backfill.backfill(self._user)
        # A fragment survives whitespace changes. Keep its original spelling for terms such as H₂O.
        fragment = max(normalize_key(term).split(), key=len)
        original = max(term.split(), key=lambda word: len(normalize_key(word)))
        modified: dict[str, int] = {}
        for query in dict.fromkeys((fragment, original.casefold(), fragment.translate(_FULL_WIDTH))):
            offset = 0
            after = None
            while True:
                page = search_index.search(
                    self._user.username,
                    self._user.clerk_user_id,
                    query,
                    "all",
                    None,
                    None,
                    offset,
                    limit,
                    modified_after=after,
                    ignore_inline_markup=True,
                )
                for row in page["results"]:
                    if row["note_type"] == "markdown":
                        modified[row["task_id"]] = row["modified_at"]
                if not page["has_more"]:
                    break
                offset += limit
                # Search ranks title hits first. Only newer body hits can displace the current top notes.
                if len(modified) >= limit:
                    cutoff = sorted(modified.values(), reverse=True)[limit - 1] + 1
                    if after is None or cutoff > after:
                        after, offset = cutoff, 0
        return sorted(modified, key=modified.__getitem__, reverse=True)[:limit], ready

    def has_course(self, course_id: str) -> bool:
        return self._reader.has_course(course_id)
