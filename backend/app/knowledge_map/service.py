"""Knowledge-map projections: deterministic views over the user's notes, knowledge points and
accepted relations. No model is called; the same inputs give the same map.

A point occurs in a note where one of its names matches. The note map shows the points of one
note by section and marks which ones an earlier note of the same course already met; the course
map unions the notes of a course; the global map holds courses and their prerequisite edges.
"""

from __future__ import annotations

from bisect import bisect_right
from collections import Counter
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Protocol

from app.knowledge_map.models import (
    CourseEdge,
    CourseMap,
    CourseNote,
    CoursePoint,
    Edge,
    GlobalCourse,
    GlobalMap,
    LearnedIn,
    NoteMap,
    NotePoint,
    NoteSuggestion,
    Occurrence,
    PointNote,
    PointNotes,
    PointSection,
    PointStatus,
    Section,
)
from app.knowledge_map.outline import Heading, parse_headings, section_at, visible_text
from app.knowledge_map.source import NoteRef, NoteSource, course_notes
from app.learning import knowledge_backend
from app.learning.models import KnowledgePoint, MatchPoint
from app.learning.relations import RelationKind, RelationRow, RelationState, accepted_edges
from app.learning.scheduling import ReviewState, needs_attention
from app.learning.service import PointNames
from app.learning.suggestion_tasks import suggestions_enabled
from app.learning.suggestions import DefinitionSource
from app.persistence.courses import CourseRecord

# Reading is bounded: every note is an object-store read.
MAX_EARLIER_NOTES = 25
MAX_COURSE_NOTES = 40
MAX_POINT_NOTES = 40


class MapKnowledge(Protocol):
    """The slice of `KnowledgeStore` the maps read."""

    def get_point(self, clerk_user_id: str, point_id: str) -> KnowledgePoint | None: ...

    def get_points(self, clerk_user_id: str, point_ids: Sequence[str]) -> list[KnowledgePoint]: ...

    def list_match_points(self, clerk_user_id: str) -> list[MatchPoint]: ...


class MapRelations(Protocol):
    """The slice of `RelationStore` the maps read."""

    def list_rows(self, clerk_user_id: str, state: RelationState) -> list[RelationRow]: ...


class MapCourses(Protocol):
    def list_courses(self, clerk_user_id: str) -> list[CourseRecord]: ...


def _utc_now() -> datetime:
    return datetime.now(UTC)


@dataclass(frozen=True)
class _Scan:
    """Where each point occurs in one note."""

    headings: list[Heading]
    title_heading: Heading | None
    # point id -> section id (None = before the first heading, or under the title) -> count
    counts: dict[str, Counter[str | None]]
    order: list[str]
    reader_counts: dict[str, Counter[str | None]]


def _scan(task_id: str, text: str, names: PointNames, reader_names: PointNames | None = None) -> _Scan:
    headings = parse_headings(text)
    title = next((heading for heading in headings if heading.level == 1), None)
    visible, starts, sources = visible_text(text)

    def count(matcher: PointNames) -> dict[str, Counter[str | None]]:
        counts: dict[str, Counter[str | None]] = {}
        for occurrence in matcher.find(task_id, visible):
            # ATX headings start a block, so the block's source line identifies the section.
            heading = section_at(headings, sources[bisect_right(starts, occurrence.start) - 1])
            section_id = None if heading is None or heading == title else heading.id
            if occurrence.key not in counts:
                counts[occurrence.key] = Counter()
            counts[occurrence.key][section_id] += 1
        return counts

    counts = count(names)
    return _Scan(headings, title, counts, list(counts), count(reader_names) if reader_names else {})


def _edge(row: RelationRow) -> Edge:
    return Edge(
        from_id=row.key.from_id,
        to_id=row.key.to_id,
        kind=row.key.kind,
        source=row.source,
        confidence=row.confidence,
    )


def _occurrences(task_id: str, counts: Counter[str | None]) -> list[Occurrence]:
    return [Occurrence(task_id=task_id, section_id=section_id, count=count) for section_id, count in counts.items()]


class KnowledgeMapService:
    def __init__(
        self,
        *,
        knowledge: MapKnowledge,
        relations: MapRelations,
        courses: MapCourses,
        notes: NoteSource,
        clerk_user_id: str,
        clock: Callable[[], datetime] = _utc_now,
    ) -> None:
        self._knowledge = knowledge
        self._relations = relations
        self._courses = courses
        self._notes = notes
        self._user = clerk_user_id
        self._clock = clock

    def _point(self, point: MatchPoint) -> dict:
        return {
            "id": point.id,
            "term": point.term,
            "kind": point.kind,
            "mastery": point.mastery,
            "needs_attention": needs_attention(
                point.mastery, ReviewState(point.review_step, point.next_review_at), self._clock()
            ),
        }

    # --- note map ---

    def note_map(self, task_id: str) -> NoteMap | None:
        """The map of one note, or None when the user has no Markdown note with this id."""
        note = self._notes.read(task_id)
        if note is None:
            return None
        refs = self._notes.list_notes()
        course_id = next((ref.course_id for ref in refs if ref.task_id == task_id), None)

        points = {point.id: point for point in self._knowledge.list_match_points(self._user)}
        relations = self._relations.list_rows(self._user, RelationState.ACCEPTED)
        prerequisites = accepted_edges(relations, RelationKind.PREREQUISITE)
        store = knowledge_backend.get_suggestion_store()
        meanings = store.meanings(self._user)
        waiting = store.list_match_suggestions(self._user, task_id)
        # A longer suggestion can win a match in the reader while the map still needs the confirmed point.
        names = PointNames(points.values(), meanings)
        reader_names = PointNames(points.values(), meanings, waiting) if waiting else None
        scan = _scan(task_id, note.text, names, reader_names)

        # Direct prerequisites of the note's points join the map, so the links to earlier lessons show.
        related = sorted(
            {
                prerequisite
                for point_id in scan.order
                for prerequisite in prerequisites.get(point_id, ())
                if prerequisite in points and prerequisite not in scan.counts
            },
            key=lambda point_id: points[point_id].term_key,
        )
        point_ids = [*scan.order, *related]
        learned, truncated = self._learned_earlier(task_id, course_id, refs, set(point_ids), names)

        sections = self._sections(scan)
        nodes: list[NotePoint] = []
        for point in self._knowledge.get_points(self._user, point_ids):
            point_id = point.id
            in_note = point_id in scan.counts
            earlier = learned.get(point_id)
            status: PointStatus = "reviewed" if earlier else ("new" if in_note else "unmet")
            nodes.append(
                NotePoint(
                    **self._point(points[point_id]),
                    definition=point.definition,
                    definition_source=DefinitionSource(point.definition_source),
                    source_url=point.source_url,
                    in_note=in_note,
                    status=status,
                    occurrences=_occurrences(task_id, scan.counts[point_id]) if in_note else [],
                    learned_in=earlier,
                )
            )
        present = {node.id for node in nodes}
        suggestion_ids = [key for key in scan.reader_counts if key not in points]
        details = store.get_waiting(self._user, suggestion_ids) if suggestion_ids else {}
        return NoteMap(
            task_id=task_id,
            title=note.title,
            course_id=course_id,
            sections=sections,
            points=nodes,
            suggestions=[
                NoteSuggestion(
                    id=item.id,
                    term=item.term,
                    kind=item.kind,
                    definition=item.definition,
                    aliases=list(item.aliases),
                    source_url=item.source_url,
                    definition_source=item.definition_source,
                    occurrences=_occurrences(task_id, scan.reader_counts[key]),
                )
                for key in suggestion_ids
                if (item := details.get(key)) is not None
            ],
            suggestions_enabled=suggestions_enabled(self._user, task_id),
            # A prerequisite edge explains a point of this note; the other kinds only link points
            # that are already on the map.
            edges=[
                _edge(row)
                for row in relations
                if row.key.from_id in present
                and row.key.to_id in present
                and (row.key.kind is not RelationKind.PREREQUISITE or row.key.to_id in scan.counts)
            ],
            earlier_truncated=truncated,
        )

    @staticmethod
    def _sections(scan: _Scan) -> list[Section]:
        """Return all headings except the note title in document order."""
        title_id = scan.title_heading.id if scan.title_heading else None
        return [
            Section(
                id=heading.id,
                title=heading.title,
                level=heading.level,
                parent_id=None if heading.parent_id == title_id else heading.parent_id,
            )
            for heading in scan.headings
            if heading != scan.title_heading
        ]

    def _learned_earlier(
        self,
        task_id: str,
        course_id: str | None,
        refs: list[NoteRef],
        wanted: set[str],
        names: PointNames,
    ) -> tuple[dict[str, LearnedIn], bool]:
        """For each wanted point, the first earlier note of the course where it already appeared."""
        if course_id is None or not wanted:
            return {}, False
        ordered = course_notes(refs, course_id)
        earlier = ordered[: next((i for i, ref in enumerate(ordered) if ref.task_id == task_id), 0)]
        truncated = len(earlier) > MAX_EARLIER_NOTES
        found: dict[str, LearnedIn] = {}
        for ref in earlier[:MAX_EARLIER_NOTES]:
            text = self._notes.read(ref.task_id)
            if text is None:
                continue
            # Keep all names in scope so the same abbreviation resolves identically on either map.
            scan = _scan(ref.task_id, text.text, names)
            for point_id in scan.order:
                if point_id not in wanted or point_id in found:
                    continue
                section_id = next(iter(scan.counts[point_id]))
                found[point_id] = LearnedIn(task_id=ref.task_id, title=text.title, section_id=section_id)
            if len(found) == len(wanted):
                break
        return found, truncated

    # --- notes of a point ---

    def point_notes(self, point_id: str) -> PointNotes | None:
        point = self._knowledge.get_point(self._user, point_id)
        if point is None:
            return None
        candidates, ready = self._notes.candidates(point.term, MAX_POINT_NOTES + 1)
        task_ids = candidates[:MAX_POINT_NOTES]
        if point.source_task_id:
            task_ids = [point.source_task_id, *(task for task in task_ids if task != point.source_task_id)]

        # Longer overlapping terms win just as they do in the reader.
        points = {point.id: point for point in self._knowledge.list_match_points(self._user)}
        names = PointNames(points.values(), knowledge_backend.get_suggestion_store().meanings(self._user))
        notes: list[PointNote] = []
        for task_id in task_ids:
            note = self._notes.read(task_id)
            if note is None:
                continue
            scan = _scan(task_id, note.text, names)
            counts = scan.counts.get(point_id, Counter())
            is_source = task_id == point.source_task_id
            if not counts and not is_source:
                continue
            titles = {heading.id: heading.title for heading in scan.headings}
            notes.append(
                PointNote(
                    task_id=task_id,
                    title=note.title,
                    is_source=is_source,
                    count=counts.total(),
                    sections=[
                        PointSection(section_id=key, title=titles[key] if key is not None else "", count=count)
                        for key, count in counts.items()
                    ],
                )
            )
        return PointNotes(notes=notes, truncated=len(candidates) > MAX_POINT_NOTES, index_building=not ready)

    # --- course map ---

    def course_map(self, course_id: str) -> CourseMap | None:
        """The map of one course, or None when the user has no such course."""
        course = next((c for c in self._courses.list_courses(self._user) if c.id == course_id), None)
        if course is None:
            return None
        refs = course_notes(self._notes.list_notes(), course_id)
        points = {point.id: point for point in self._knowledge.list_match_points(self._user)}
        names = PointNames(points.values(), knowledge_backend.get_suggestion_store().meanings(self._user))

        notes: list[CourseNote] = []
        occurrences: dict[str, list[Occurrence]] = {}
        first_note: dict[str, str] = {}
        for ref in refs[:MAX_COURSE_NOTES]:
            text = self._notes.read(ref.task_id)
            if text is None:
                continue
            scan = _scan(ref.task_id, text.text, names)
            notes.append(CourseNote(task_id=ref.task_id, title=text.title, point_count=len(scan.order)))
            for point_id in scan.order:
                first_note.setdefault(point_id, ref.task_id)
                occurrences.setdefault(point_id, []).extend(_occurrences(ref.task_id, scan.counts[point_id]))

        relations = self._relations.list_rows(self._user, RelationState.ACCEPTED)
        return CourseMap(
            course_id=course.id,
            name=course.name,
            notes=notes,
            points=[
                CoursePoint(**self._point(points[point_id]), first_task_id=first_note[point_id], occurrences=found)
                for point_id, found in occurrences.items()
            ],
            edges=[_edge(row) for row in relations if row.key.from_id in occurrences and row.key.to_id in occurrences],
            notes_truncated=len(refs) > MAX_COURSE_NOTES,
        )

    # --- global map ---

    def global_map(self) -> GlobalMap:
        """Courses and course prerequisite edges; knowledge points stay in their course maps."""
        courses = self._courses.list_courses(self._user)
        counts = Counter(ref.course_id for ref in self._notes.list_notes())
        return GlobalMap(
            courses=[
                GlobalCourse(
                    id=course.id,
                    name=course.name,
                    note_count=counts.get(course.id, 0),
                    prerequisite_ids=list(course.prerequisite_ids),
                )
                for course in courses
            ],
            edges=[
                CourseEdge(from_id=prerequisite, to_id=course.id)
                for course in courses
                for prerequisite in course.prerequisite_ids
            ],
            uncategorized_note_count=counts.get(None, 0),
        )
