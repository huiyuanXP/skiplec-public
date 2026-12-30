"""The notes a cheat sheet is written from: one note, or every Markdown note of a course.

Reads go through the notes module's storage helpers under the caller's own namespace, so a
task id that belongs to someone else, or a note in the trash, resolves to nothing.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Protocol

from app.auth.dependencies import CurrentUser
from app.notes.course_store import get_course_store
from app.notes.note_helpers import _find_note_md_file, _read_file_content
from app.notes.routes import list_user_notes
from app.notes.trash_store import get_trash_store
from app.shared.document_ownership import paper_document_ids

# A course sheet reads at most this many notes, in the order the notes list shows them.
MAX_COURSE_NOTES = 30

_H1 = re.compile(r"^#[ \t]+(.+?)[ \t]*$", re.MULTILINE)


@dataclass(frozen=True)
class NoteText:
    task_id: str
    title: str
    text: str


@dataclass(frozen=True)
class CourseNotes:
    name: str
    notes: list[NoteText]


class NoteSource(Protocol):
    def note(self, task_id: str) -> NoteText | None:
        """The Markdown note of the task, or None when the user has no such note."""
        ...

    def has_course(self, course_id: str) -> bool:
        """Whether the user has this course."""
        ...

    def course(self, course_id: str) -> CourseNotes | None:
        """The course's Markdown notes, or None when the user has no such course."""
        ...


def title_of(markdown: str) -> str | None:
    match = _H1.search(markdown)
    return match.group(1) if match else None


class UserNoteSource:
    def __init__(self, user: CurrentUser, *, strict: bool = False) -> None:
        """``strict`` raises StorageReadError for an unreadable note instead of leaving it out."""
        self._user = user
        self._strict = strict

    def note(self, task_id: str) -> NoteText | None:
        if not task_id or ".." in task_id or "/" in task_id or "\\" in task_id:
            return None
        # The one reader behind cheat sheets, knowledge maps, progress and Vibe Study: a note in
        # the trash or an uploaded paper is not there.
        username = self._user.username
        if get_trash_store().is_note_trashed(self._user.clerk_user_id, task_id) or task_id in paper_document_ids(username):
            return None
        file_name = _find_note_md_file(username, task_id, strict=self._strict)
        text = _read_file_content(username, task_id, file_name, strict=self._strict)
        if text is None:
            return None
        return NoteText(task_id, title_of(text) or task_id, text)

    def _find_course(self, course_id: str):
        courses = get_course_store().list_courses(self._user.clerk_user_id)
        return next((c for c in courses if c.id == course_id), None)

    def has_course(self, course_id: str) -> bool:
        return self._find_course(course_id) is not None

    def course(self, course_id: str) -> CourseNotes | None:
        course = self._find_course(course_id)
        if course is None:
            return None
        items = [
            item
            for item in list_user_notes(self._user)
            if item.course_id == course_id and item.note_type == "markdown"
        ][:MAX_COURSE_NOTES]
        notes = [note for item in items if (note := self.note(item.task_id)) is not None]
        return CourseNotes(course.name, notes)
