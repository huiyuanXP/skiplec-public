"""Storage seam of reading progress.

Both persistence backends (SQLAlchemy and the Aurora Data API) implement
`ProgressStore`. Every method is scoped to one `clerk_user_id`.
A note or paper holds its furthest fraction; a note also holds one summary per
chapter, while a paper keeps its chapters empty. Independent reads keep their
identities when several of them share a chapter.
"""

from __future__ import annotations

from collections.abc import Callable, Collection
from dataclasses import dataclass
from datetime import datetime
from typing import Protocol

from app.learning.quiz_store import Outline

# Bounds that keep every read well under the Data API's 1 MiB response limit.
MAX_POINTS_PER_CHAPTER = 40
# A joined row needs up to 1,200 bytes for a 200-character escaped title and
# 1,680 for 40 JSON-encoded UUIDs. Budget 4 KiB including note fields and Data API
# envelopes: 4 notes × 60 chapters × 4 KiB = 960 KiB, below the 1 MiB limit.
NOTES_PER_QUERY = 4


def to_permille(fraction: float) -> int:
    """Stored precision of a read fraction: thousandths, clamped to 0-1."""
    return round(min(max(fraction, 0.0), 1.0) * 1000)


def from_permille(permille: int) -> float:
    return permille / 1000


class ProgressStoreError(RuntimeError):
    """A reading-progress persistence operation failed."""


@dataclass(frozen=True)
class ChapterRecord:
    index: int
    title: str
    read_fraction: float
    point_ids: tuple[str, ...]
    manual_complete: bool = False


@dataclass(frozen=True)
class NoteProgressRecord:
    task_id: str
    furthest_fraction: float
    chapters: tuple[ChapterRecord, ...]
    # When the chapter structure was last derived from the note text.
    linked_at: datetime | None
    updated_at: datetime
    # The digest of the note text the chapters were derived from; empty for rows from before it was recorded.
    note_digest: str = ""


@dataclass(frozen=True)
class ReadRecord:
    """One read, numbered within its note and anchored to its original text."""

    no: int
    chapter_index: int | None
    origin_digest: str
    read_fraction: float
    manual_complete: bool
    # A chapterless read needs its last placement to recognize returning text.
    title: str = ""
    digest: str = ""
    outline: Outline = ()


@dataclass(frozen=True)
class NoteProgressState:
    """A note's reading progress in the shape the merge rules read and write."""

    furthest_fraction: float = 0.0
    chapters: tuple[ChapterRecord, ...] = ()
    linked_at: datetime | None = None
    note_digest: str = ""
    outline: Outline = ()
    # In ascending order of read number, including chapterless reads.
    reads: tuple[ReadRecord, ...] = ()
    chapters_digest: str = ""


class ProgressStore(Protocol):
    def get_note_progress(self, clerk_user_id: str, task_id: str) -> NoteProgressRecord | None: ...

    def list_note_progress(self, clerk_user_id: str, task_ids: Collection[str]) -> dict[str, NoteProgressRecord]:
        """The progress of the notes the user has opened; unknown ids are left out."""
        ...

    def update(
        self,
        clerk_user_id: str,
        task_id: str,
        change: Callable[[NoteProgressState | None], NoteProgressState | None],
    ) -> NoteProgressRecord | None:
        """Lock the note's progress row in one transaction, pass the stored state (or None) to `change`,
        write the state it returns and return the saved record.

        When `change` returns None nothing is written and None is returned. `change` is pure and
        may be rerun once when a concurrent first write loses the insert race.
        """
        ...

    def delete_note(self, clerk_user_id: str, task_id: str) -> None:
        """Remove the note's progress, chapters and reads; used when the note is deleted for good."""
        ...
