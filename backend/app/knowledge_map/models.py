"""The shapes the knowledge-map API returns.

Node ids are stable identifiers the URL can carry (`node=`): a knowledge point's id in the note
and course maps, a course's id in the global map, a heading slug (`sec=`) for sections.
"""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel

from app.learning.knowledge_operations import SuggestionResponse
from app.learning.models import KnowledgeKind
from app.learning.relations import RelationKind, RelationSource
from app.learning.suggestions import DefinitionSource

PointStatus = Literal["new", "reviewed", "unmet"]


class Section(BaseModel):
    """A section heading whose `id` is the reader's `sec=` slug."""

    id: str
    title: str
    level: int
    parent_id: str | None


class Occurrence(BaseModel):
    """Where a point appears: a note, its section (None = before the first heading), a count."""

    task_id: str
    section_id: str | None
    count: int


class PointSection(BaseModel):
    section_id: str | None
    title: str
    count: int


class PointNote(BaseModel):
    task_id: str
    title: str
    is_source: bool
    count: int
    sections: list[PointSection]


class PointNotes(BaseModel):
    notes: list[PointNote]
    truncated: bool
    index_building: bool


class LearnedIn(BaseModel):
    """The earliest earlier note of the course where a point already appeared."""

    task_id: str
    title: str
    section_id: str | None


class MapPoint(BaseModel):
    id: str
    term: str
    kind: KnowledgeKind
    mastery: int
    needs_attention: bool


class NotePoint(MapPoint):
    definition: str
    definition_source: DefinitionSource
    source_url: str | None
    # False for a prerequisite that does not occur in this note.
    in_note: bool
    # `new`: first met in this note; `reviewed`: met in an earlier note of the course;
    # `unmet`: a prerequisite not met in this note or any earlier one.
    status: PointStatus
    occurrences: list[Occurrence]
    learned_in: LearnedIn | None


class NoteSuggestion(SuggestionResponse):
    occurrences: list[Occurrence]


class Edge(BaseModel):
    """An accepted relation between two points: `to_id` requires `from_id` (prerequisite),
    `from_id` contains `to_id` (contains), or the two are alike in no direction (similar)."""

    from_id: str
    to_id: str
    kind: RelationKind
    source: RelationSource
    # Percent; None for a relation the user drew.
    confidence: int | None


class CourseEdge(BaseModel):
    """Course `to_id` requires course `from_id`."""

    from_id: str
    to_id: str


class NoteMap(BaseModel):
    task_id: str
    title: str
    course_id: str | None
    # All headings except the note title, in document order.
    sections: list[Section]
    points: list[NotePoint]
    suggestions: list[NoteSuggestion]
    suggestions_enabled: bool
    edges: list[Edge]
    # Earlier notes of the course were not all read (the read limit was reached).
    earlier_truncated: bool


class CourseNote(BaseModel):
    task_id: str
    title: str
    point_count: int


class CoursePoint(MapPoint):
    # The note where the point is first met, in learning order.
    first_task_id: str
    occurrences: list[Occurrence]


class CourseMap(BaseModel):
    course_id: str
    name: str
    # Notes in learning order.
    notes: list[CourseNote]
    points: list[CoursePoint]
    edges: list[Edge]
    notes_truncated: bool


class GlobalCourse(BaseModel):
    id: str
    name: str
    note_count: int
    prerequisite_ids: list[str]


class GlobalMap(BaseModel):
    courses: list[GlobalCourse]
    # Course prerequisite edges only; knowledge points stay in their course maps.
    edges: list[CourseEdge]
    uncategorized_note_count: int
