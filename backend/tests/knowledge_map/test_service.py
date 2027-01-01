"""KnowledgeMapService over in-memory notes, points and edges (no model, no storage)."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import UTC, datetime
from types import SimpleNamespace

import pytest

from app.kernel.note_source import NoteText, title_of
from app.knowledge_map import service as map_service
from app.knowledge_map.service import KnowledgeMapService
from app.knowledge_map.source import NoteRef
from app.learning.models import KnowledgeKind, MatchPoint
from app.learning.relations import RelationKey, RelationKind, RelationRow, RelationSource, RelationState
from app.learning.source_match import normalize_key
from app.learning.suggestions import DefinitionSource, MatchSuggestion, Suggestion, SuggestionState
from app.persistence.courses import CourseRecord

NOW = datetime(2026, 12, 10, tzinfo=UTC)
USER = "clerk_map"


@dataclass
class FakeNotes:
    notes: dict[str, tuple[NoteRef, str]] = field(default_factory=dict)
    reads: list[str] = field(default_factory=list)

    def add(self, task_id, markdown, *, course=None, sort_order=0, mtime=0.0, note_type="markdown"):
        self.notes[task_id] = (NoteRef(task_id, course, note_type, sort_order, mtime), markdown)

    def list_notes(self):
        return [ref for ref, _ in self.notes.values()]

    def candidates(self, term, limit):
        fragment = max(normalize_key(term).split(), key=len)
        hits = [ref for ref, text in self.notes.values() if ref.note_type == "markdown" and fragment in text.casefold()]
        hits.sort(key=lambda ref: ref.mtime, reverse=True)
        return [ref.task_id for ref in hits[:limit]], True

    def read(self, task_id):
        self.reads.append(task_id)
        entry = self.notes.get(task_id)
        if entry is None or entry[0].note_type != "markdown":
            return None
        return NoteText(task_id, title_of(entry[1]) or task_id, entry[1])


@dataclass
class FakeKnowledge:
    """The knowledge and suggestion stores the maps read, over in-memory rows."""

    points: list[MatchPoint] = field(default_factory=list)
    by_note: dict[str, dict[str, str]] = field(default_factory=dict)
    meaning_reads: int = 0
    sources: dict[str, str | None] = field(default_factory=dict)
    definitions: dict[str, tuple[str, str, str | None]] = field(default_factory=dict)
    waiting: list[Suggestion] = field(default_factory=list)
    scan_enabled: dict[str, bool] = field(default_factory=dict)
    detail_reads: list[list[str]] = field(default_factory=list)
    removed: set[str] = field(default_factory=set)
    point_reads: int = 0

    def meanings(self, clerk_user_id):
        assert clerk_user_id == USER
        self.meaning_reads += 1
        return self.by_note

    def add(
        self,
        point_id,
        term,
        mastery=0,
        kind=KnowledgeKind.CONCEPT,
        aliases=(),
        source_task_id=None,
        definition="",
        definition_source="user",
        source_url=None,
    ):
        self.points.append(MatchPoint(point_id, term, normalize_key(term), kind, mastery, -1, None, aliases=aliases))
        self.sources[point_id] = source_task_id
        self.definitions[point_id] = (definition, definition_source, source_url)

    def get_point(self, clerk_user_id, point_id):
        assert clerk_user_id == USER
        point = next((p for p in self.points if p.id == point_id), None)
        if point is None:
            return None
        return SimpleNamespace(term=point.term, source_task_id=self.sources[point_id])

    def get_points(self, clerk_user_id, point_ids):
        assert clerk_user_id == USER
        self.point_reads += 1
        found = {point.id: point for point in self.points if point.id not in self.removed}
        points = []
        for point_id in dict.fromkeys(point_ids):
            point = found.get(point_id)
            if point is None:
                continue
            definition, definition_source, source_url = self.definitions[point_id]
            points.append(
                SimpleNamespace(
                    id=point.id,
                    definition=definition,
                    definition_source=definition_source,
                    source_url=source_url,
                )
            )
        return points

    def list_match_points(self, clerk_user_id):
        assert clerk_user_id == USER
        return list(self.points)

    def list_match_suggestions(self, clerk_user_id, task_id):
        assert clerk_user_id == USER and task_id
        return [MatchSuggestion(item.id, item.term, item.term_key, item.aliases) for item in self.waiting]

    def get_waiting(self, clerk_user_id, ids):
        assert clerk_user_id == USER
        wanted = set(ids)
        self.detail_reads.append(sorted(wanted))
        return {item.id: item for item in self.waiting if item.id in wanted}

    def enabled(self, clerk_user_id, task_id):
        assert clerk_user_id == USER
        return self.scan_enabled.get(task_id, True)


@dataclass
class FakeRelations:
    rows: list[RelationRow] = field(default_factory=list)

    def add(self, kind, from_id, to_id, confidence=None):
        source = RelationSource.MANUAL if confidence is None else RelationSource.MODEL
        key = RelationKey.of(kind, from_id, to_id)
        self.rows.append(RelationRow(key, RelationState.ACCEPTED, source, confidence))

    def require(self, edges):
        """Accepted prerequisites given as point id -> ids of the points it requires."""
        for point_id, required in edges.items():
            for prerequisite in required:
                self.add(RelationKind.PREREQUISITE, prerequisite, point_id)

    def list_rows(self, clerk_user_id, state):
        assert (clerk_user_id, state) == (USER, RelationState.ACCEPTED)
        return sorted(self.rows, key=lambda row: row.key)


@dataclass
class FakeCourses:
    courses: list[CourseRecord] = field(default_factory=list)

    def add(self, course_id, name, prerequisites=()):
        self.courses.append(CourseRecord(course_id, name, 0, tuple(prerequisites), NOW, NOW))

    def list_courses(self, clerk_user_id):
        assert clerk_user_id == USER
        return list(self.courses)


@pytest.fixture
def notes() -> FakeNotes:
    return FakeNotes()


@pytest.fixture
def knowledge() -> FakeKnowledge:
    return FakeKnowledge()


@pytest.fixture
def relations() -> FakeRelations:
    return FakeRelations()


@pytest.fixture
def courses() -> FakeCourses:
    return FakeCourses()


@pytest.fixture
def service(notes, knowledge, relations, courses, monkeypatch) -> KnowledgeMapService:
    monkeypatch.setattr(map_service.knowledge_backend, "get_suggestion_store", lambda: knowledge)
    return KnowledgeMapService(
        knowledge=knowledge,
        relations=relations,
        courses=courses,
        notes=notes,
        clerk_user_id=USER,
        clock=lambda: NOW,
    )


LECTURE_1 = """# Lecture 1

Intro mentions a vector early.

## Vectors

A vector has magnitude. The dot product combines two vectors.

## Matrices

A matrix maps vectors.
"""

LECTURE_2 = """# Lecture 2

## Eigenvalues

An eigenvalue of a matrix scales an eigenvector.
"""


def _waiting_suggestion(
    item_id: str,
    term: str,
    *,
    aliases: tuple[str, ...] = (),
    definition: str = "",
    definition_source: DefinitionSource = DefinitionSource.NOTE,
    source_url: str | None = None,
) -> Suggestion:
    return Suggestion(
        id=item_id,
        clerk_user_id=USER,
        term=term,
        term_key=normalize_key(term),
        kind=KnowledgeKind.CONCEPT,
        definition=definition,
        aliases=aliases,
        source_url=source_url,
        definition_source=definition_source,
        source_task_id="source",
        state=SuggestionState.SUGGESTED,
        created_at=NOW,
        updated_at=NOW,
    )


# --- note map ---


def test_note_and_course_maps_use_each_notes_own_meaning(service, notes, courses, knowledge):
    courses.add("course", "Optimization")
    knowledge.add("p", "Gradient descent", aliases=("GD", "梯度下降"))
    knowledge.by_note = {"a": {"gd": ""}, "b": {"gd": "p"}}
    notes.add("a", "GD", course="course", sort_order=1)
    notes.add("b", "GD", course="course", sort_order=2)
    notes.add("c", "梯度下降", course="course", sort_order=3)

    [point] = service.note_map("c").points
    assert (point.id, point.learned_in.task_id) == ("p", "b")
    assert knowledge.meaning_reads == 1
    [course_point] = service.course_map("course").points
    assert [hit.task_id for hit in course_point.occurrences] == ["b", "c"]
    assert knowledge.meaning_reads == 2


def test_course_map_uses_common_aliases_only_in_confirmed_notes(service, notes, courses, knowledge):
    courses.add("course", "Statistics")
    knowledge.add("p", "exploitation", aliases=("利用",))
    knowledge.by_note = {"bandits": {"利用": "p"}}
    notes.add("linear", "利用最小二乘", course="course", sort_order=1)
    notes.add("bandits", "利用", course="course", sort_order=2)
    [point] = service.course_map("course").points
    assert [hit.task_id for hit in point.occurrences] == ["bandits"]


def test_note_map_uses_visible_inline_text_and_source_sections(service, notes, knowledge):
    knowledge.add("memory", "虚拟内存")
    knowledge.add("url", "hidden")
    knowledge.add("escaped", "a*b")
    notes.add(
        "t1",
        "## First\n\n虚拟`内存`，虚拟[内存](https://hidden.example)，虚拟<span title='hidden'>内存</span>。\n\n"
        "## Second\n\n虚拟~~内存~~，虚拟==内存==，虚拟***内存***，a\\*b。",
    )

    result = service.note_map("t1")

    assert [point.id for point in result.points] == ["memory", "escaped"]
    assert [(o.section_id, o.count) for o in result.points[0].occurrences] == [("first", 3), ("second", 3)]


@pytest.mark.parametrize(
    "markdown",
    ["Gradient\n\ndescent", "# Gradient\n\ndescent", "- Gradient\n- descent", "| Gradient | descent |\n| --- | --- |"],
)
def test_note_map_keeps_blocks_separate(service, notes, knowledge, markdown):
    knowledge.add("term", "Gradient descent")
    notes.add("t1", markdown)

    assert service.note_map("t1").points == []


def test_note_map_preserves_literal_symbols_in_prose_math_and_code(service, notes, knowledge):
    for term in ("snake_case", "x**y**", "a_b_c", "虚拟**内存**", "虚拟内存", "snakecase", "xy"):
        knowledge.add(term, term)
    notes.add(
        "t1",
        "snake_case and $x**y**$\n\n$$\na_b_c\n$$\n\n```txt\n虚拟**内存**\n```\n",
    )

    assert [p.term for p in service.note_map("t1").points] == [
        "snake_case",
        "x**y**",
        "a_b_c",
        "虚拟**内存**",
    ]


def test_note_map_lists_points_in_document_order_with_their_sections(service, notes, knowledge):
    knowledge.add("p-vector", "vector")
    knowledge.add("p-matrix", "matrix", mastery=100)
    knowledge.add("p-unseen", "tensor")
    notes.add("t1", LECTURE_1)

    result = service.note_map("t1")

    assert result is not None
    assert (result.task_id, result.title, result.course_id) == ("t1", "Lecture 1", None)
    assert [point.id for point in result.points] == ["p-vector", "p-matrix"]
    vector = result.points[0]
    assert [(o.section_id, o.count) for o in vector.occurrences] == [(None, 1), ("vectors", 1)]
    assert vector.in_note and vector.status == "new" and vector.learned_in is None
    assert (result.points[1].mastery, result.points[1].needs_attention) == (100, False)
    assert [(s.id, s.level, s.parent_id) for s in result.sections] == [("vectors", 2, None), ("matrices", 2, None)]


def test_note_map_returns_waiting_suggestions_with_definitions_and_sections(service, notes, knowledge):
    knowledge.add("p-network", "network", definition="A connected graph")
    notes.add("t1", "# T\n\nA neural network.\n\n## Basics\n\nNeural network again and network alone.\n")
    baseline = service.note_map("t1")
    assert baseline.suggestions == [] and baseline.suggestions_enabled is True
    assert knowledge.detail_reads == []

    knowledge.waiting = [
        _waiting_suggestion(
            "s-neural",
            "neural network",
            aliases=("NN",),
            definition="A layered model",
            definition_source=DefinitionSource.WIKIPEDIA,
            source_url="https://en.wikipedia.org/wiki/Neural_network",
        ),
        _waiting_suggestion("s-entropy", "entropy", definition="Disorder"),
    ]

    result = service.note_map("t1")

    assert result.suggestions_enabled is True
    assert [item.id for item in result.suggestions] == ["s-neural"]
    suggestion = result.suggestions[0]
    assert (suggestion.term, suggestion.kind) == ("neural network", KnowledgeKind.CONCEPT)
    assert (suggestion.definition, suggestion.definition_source, suggestion.source_url) == (
        "A layered model",
        DefinitionSource.WIKIPEDIA,
        "https://en.wikipedia.org/wiki/Neural_network",
    )
    assert suggestion.aliases == ["NN"]
    assert [(o.section_id, o.count) for o in suggestion.occurrences] == [(None, 1), ("basics", 1)]
    assert result.points == baseline.points
    assert result.edges == baseline.edges
    point = next(point for point in result.points if point.id == "p-network")
    assert (point.definition, point.definition_source, point.source_url) == ("A connected graph", "user", None)
    assert (point.in_note, point.status) == (True, "new")
    assert [(o.section_id, o.count) for o in point.occurrences] == [(None, 1), ("basics", 2)]
    assert knowledge.detail_reads == [["s-neural"]]


def test_note_map_batches_point_definitions_and_skips_removed_points(service, notes, knowledge, relations):
    knowledge.add("p-vector", "vector", definition="A magnitude")
    knowledge.add("p-matrix", "matrix", definition="A grid")
    relations.require({"p-matrix": ["p-vector"]})
    notes.add("t1", LECTURE_1)

    baseline = service.note_map("t1")

    assert knowledge.point_reads == 1
    assert [(point.id, point.definition) for point in baseline.points] == [
        ("p-vector", "A magnitude"),
        ("p-matrix", "A grid"),
    ]
    assert [(edge.from_id, edge.to_id) for edge in baseline.edges] == [("p-vector", "p-matrix")]

    knowledge.removed = {"p-vector"}
    result = service.note_map("t1")

    assert knowledge.point_reads == 2
    assert [point.id for point in result.points] == ["p-matrix"]
    assert result.edges == []


def test_note_map_does_not_repeat_a_point_that_is_already_confirmed_as_a_suggestion(service, notes, knowledge):
    knowledge.add("p-tensor", "tensor")
    notes.add("t1", "# T\n\nA tensor.\n")
    knowledge.waiting = [
        _waiting_suggestion("p-tensor", "tensor"),
        _waiting_suggestion("other-tensor", "tensor"),
        _waiting_suggestion("s-vector", "vector"),
    ]

    result = service.note_map("t1")

    assert [point.id for point in result.points] == ["p-tensor"]
    assert result.suggestions == []
    assert knowledge.detail_reads == []


def test_note_map_reports_the_suggestion_switch(service, notes, knowledge):
    knowledge.add("p-vector", "vector")
    notes.add("t1", "# T\n\nA vector.\n")

    assert service.note_map("t1").suggestions_enabled is True
    knowledge.scan_enabled["t1"] = False
    assert service.note_map("t1").suggestions_enabled is False
    knowledge.scan_enabled["t1"] = True
    assert service.note_map("t1").suggestions_enabled is True


@pytest.mark.parametrize("term", ["vector", None], ids=["with-a-point", "without-points"])
def test_note_map_lists_every_heading_with_or_without_points(service, notes, knowledge, term):
    if term is not None:
        knowledge.add("p-vector", term)
    notes.add(
        "t1", "# Title\n\n## Part\n\n### Empty\n\nNothing.\n\n### Deep\n\nA vector here.\n\n## Other\n\nNothing.\n"
    )

    result = service.note_map("t1")

    assert [(s.id, s.parent_id) for s in result.sections] == [
        ("part", None),
        ("empty", "part"),
        ("deep", "part"),
        ("other", None),
    ]
    assert [point.id for point in result.points] == (["p-vector"] if term is not None else [])


def test_note_map_without_headings_or_points_is_empty(service, notes):
    notes.add("t1", "Plain prose only.\n")

    result = service.note_map("t1")

    assert (result.sections, result.points) == ([], [])


def test_a_note_that_is_not_the_users_or_has_no_markdown_has_no_map(service, notes):
    notes.add("html", "<p>x</p>", note_type="html")

    assert service.note_map("missing") is None
    assert service.note_map("html") is None


def test_points_met_in_an_earlier_note_of_the_course_are_marked_reviewed(service, notes, knowledge):
    knowledge.add("p-vector", "vector")
    knowledge.add("p-matrix", "matrix")
    knowledge.add("p-eigen", "eigenvalue")
    notes.add("t1", LECTURE_1, course="c1", mtime=1)
    notes.add("t2", LECTURE_2, course="c1", mtime=2)
    notes.add("t3", "# Later\n\nEigenvalue and matrix again.\n", course="c1", mtime=3)

    result = service.note_map("t2")

    by_id = {point.id: point for point in result.points}
    assert by_id["p-matrix"].status == "reviewed"
    assert (by_id["p-matrix"].learned_in.task_id, by_id["p-matrix"].learned_in.section_id) == ("t1", "matrices")
    assert by_id["p-matrix"].learned_in.title == "Lecture 1"
    assert by_id["p-eigen"].status == "new" and by_id["p-eigen"].learned_in is None
    assert "p-vector" not in by_id


def test_the_learning_order_follows_the_users_arrangement_then_age(service, notes, knowledge):
    knowledge.add("p-matrix", "matrix")
    # Newest note, but the user arranged it first: it is the earlier lesson.
    notes.add("arranged", "# Arranged\n\nA matrix.\n", course="c1", sort_order=1, mtime=9)
    notes.add("old", "# Old\n\nA matrix.\n", course="c1", mtime=1)
    notes.add("current", "# Current\n\nA matrix.\n", course="c1", mtime=5)

    assert service.note_map("current").points[0].learned_in.task_id == "arranged"
    assert service.note_map("arranged").points[0].status == "new"
    assert service.note_map("old").points[0].learned_in.task_id == "arranged"


def test_notes_of_other_courses_and_uncategorized_notes_do_not_count_as_earlier(service, notes, knowledge):
    knowledge.add("p-matrix", "matrix")
    notes.add("elsewhere", "# Other\n\nA matrix.\n", course="c2", mtime=1)
    notes.add("loose", "# Loose\n\nA matrix.\n", mtime=1)
    notes.add("t2", "# Lecture\n\nA matrix.\n", course="c1", mtime=2)

    assert service.note_map("t2").points[0].status == "new"
    assert service.note_map("loose").points[0].status == "new"


def test_prerequisites_join_the_map_with_their_earlier_lesson_or_as_unmet(service, notes, knowledge, relations):
    knowledge.add("p-vector", "vector")
    knowledge.add("p-matrix", "matrix")
    knowledge.add("p-eigen", "eigenvalue")
    knowledge.add("p-field", "field")
    relations.require({"p-eigen": ["p-matrix", "p-field"], "p-matrix": ["p-vector"]})
    notes.add("t1", "# Lecture 1\n\nA vector.\n", course="c1", mtime=1)
    notes.add("t2", LECTURE_2, course="c1", mtime=2)

    result = service.note_map("t2")

    by_id = {point.id: point for point in result.points}
    assert [p.id for p in result.points] == ["p-eigen", "p-matrix", "p-field", "p-vector"]
    assert (by_id["p-matrix"].in_note, by_id["p-matrix"].status) == (True, "new")
    assert (by_id["p-field"].in_note, by_id["p-field"].status, by_id["p-field"].occurrences) == (False, "unmet", [])
    assert (by_id["p-vector"].in_note, by_id["p-vector"].status, by_id["p-vector"].learned_in.task_id) == (
        False,
        "reviewed",
        "t1",
    )
    assert {(e.from_id, e.to_id) for e in result.edges} == {
        ("p-matrix", "p-eigen"),
        ("p-field", "p-eigen"),
        ("p-vector", "p-matrix"),
    }


def test_a_prerequisite_met_earlier_is_reviewed_and_keeps_its_edge(service, notes, knowledge, relations):
    knowledge.add("p-vector", "vector")
    knowledge.add("p-matrix", "matrix")
    relations.require({"p-matrix": ["p-vector"]})
    notes.add("t1", "# L1\n\nA vector.\n", course="c1", mtime=1)
    notes.add("t2", "# L2\n\nA matrix.\n", course="c1", mtime=2)

    result = service.note_map("t2")

    vector = next(point for point in result.points if point.id == "p-vector")
    assert (vector.in_note, vector.status, vector.learned_in.task_id) == (False, "reviewed", "t1")
    assert [(e.from_id, e.to_id) for e in result.edges] == [("p-vector", "p-matrix")]


def test_contains_and_similar_link_only_points_already_on_the_map(service, notes, knowledge, relations, courses):
    for point_id, term in (
        ("p-vector", "vector"),
        ("p-matrix", "matrix"),
        ("p-tensor", "tensor"),
        ("p-field", "field"),
    ):
        knowledge.add(point_id, term)
    relations.add(RelationKind.CONTAINS, "p-matrix", "p-vector", confidence=80)
    relations.add(RelationKind.SIMILAR, "p-vector", "p-matrix")
    # Neither brings a point of its own into the map.
    relations.add(RelationKind.CONTAINS, "p-tensor", "p-matrix")
    relations.add(RelationKind.SIMILAR, "p-vector", "p-field")
    courses.add("c1", "Algebra")
    notes.add("t1", LECTURE_1, course="c1")

    note = service.note_map("t1")
    course = service.course_map("c1")

    for result in (note, course):
        assert {point.id for point in result.points} == {"p-vector", "p-matrix"}
        assert [(e.kind, e.from_id, e.to_id, e.source, e.confidence) for e in result.edges] == [
            ("contains", "p-matrix", "p-vector", "model", 80),
            ("similar", "p-matrix", "p-vector", "manual", None),
        ]


def test_a_prerequisite_brought_into_the_map_is_linked_by_the_other_kinds_too(service, notes, knowledge, relations):
    knowledge.add("p-eigen", "eigenvalue")
    knowledge.add("p-matrix", "matrix")
    knowledge.add("p-field", "field")
    relations.require({"p-eigen": ["p-field"], "p-field": ["p-matrix"]})
    relations.add(RelationKind.SIMILAR, "p-field", "p-matrix")
    notes.add("t1", "# L\n\nAn eigenvalue of a matrix.\n")

    result = service.note_map("t1")

    # `p-field` joins as a prerequisite of a point of the note, so its similar link shows; the
    # prerequisite of a point outside the note stays hidden.
    assert [point.id for point in result.points] == ["p-eigen", "p-matrix", "p-field"]
    assert {(e.kind, e.from_id, e.to_id) for e in result.edges} == {
        ("prerequisite", "p-field", "p-eigen"),
        ("similar", "p-field", "p-matrix"),
    }


def test_node_ids_are_stable_across_requests(service, notes, knowledge):
    knowledge.add("p-vector", "vector")
    notes.add("t1", LECTURE_1, course="c1")

    assert service.note_map("t1") == service.note_map("t1")
    assert service.note_map("t1").points[0].id == "p-vector"


def test_reading_earlier_notes_is_bounded_and_reports_it(service, notes, knowledge, monkeypatch):
    monkeypatch.setattr(map_service, "MAX_EARLIER_NOTES", 2)
    knowledge.add("p-matrix", "matrix")
    for index in range(4):
        notes.add(f"e{index}", f"# E{index}\n\nNothing.\n", course="c1", mtime=index)
    notes.add("current", "# Current\n\nA matrix.\n", course="c1", mtime=10)

    result = service.note_map("current")

    assert result.earlier_truncated is True
    assert notes.reads.count("e0") == 1 and "e3" not in notes.reads


# --- notes of a point ---


def test_point_notes_keep_the_source_after_edits_and_count_only_highlighted_terms(service, notes, knowledge):
    knowledge.add("v", "vector", source_task_id="origin")
    knowledge.add("space", "vector space")
    notes.add("origin", "# First lesson\n\nRewritten.")
    notes.add("old", LECTURE_1, mtime=1)
    notes.add("recent", "# Algebra\n\nVector.\n\n## **Part** A\nVector space. Vector, VECTOR.", mtime=2)
    notes.add("similar", "Vectors and eigenvector.")
    notes.add("longer", "A vector space.")
    notes.add("unrelated", "A matrix.")

    result = service.point_notes("v")

    assert [(n.task_id, n.is_source, n.count) for n in result.notes] == [
        ("origin", True, 0),
        ("recent", False, 3),
        ("old", False, 2),
    ]
    assert result.notes[0].sections == []
    assert [(s.section_id, s.title, s.count) for s in result.notes[1].sections] == [
        (None, "", 1),
        ("part-a", "Part A", 2),
    ]
    assert "unrelated" not in notes.reads
    assert not result.truncated


def test_point_notes_read_the_source_once_and_bound_candidate_reads(service, notes, knowledge):
    knowledge.add("v", "vector", source_task_id="n1")
    for index in range(41):
        notes.add(f"n{index}", "A vector.", mtime=index)
    notes.add("html", "Vector", note_type="html", mtime=42)

    result = service.point_notes("v")

    assert result.truncated
    assert notes.reads == ["n1", *(f"n{i}" for i in range(40, 1, -1))]
    assert result.notes[0].is_source and result.notes[0].count == 1


# --- course map ---


def test_course_map_unions_the_notes_in_learning_order(service, notes, knowledge, relations, courses):
    courses.add("c1", "Linear algebra")
    knowledge.add("p-vector", "vector")
    knowledge.add("p-matrix", "matrix")
    knowledge.add("p-eigen", "eigenvalue")
    knowledge.add("p-other", "tensor")
    relations.require({"p-eigen": ["p-matrix", "p-other"], "p-matrix": ["p-vector"]})
    notes.add("t2", LECTURE_2, course="c1", mtime=2)
    notes.add("t1", LECTURE_1, course="c1", mtime=1)
    notes.add("html", "<p>vector</p>", course="c1", mtime=0, note_type="html")
    notes.add("elsewhere", "# Else\n\nA tensor.\n", course="c2", mtime=1)

    result = service.course_map("c1")

    assert (result.course_id, result.name, result.notes_truncated) == ("c1", "Linear algebra", False)
    assert [(n.task_id, n.title, n.point_count) for n in result.notes] == [
        ("t1", "Lecture 1", 2),
        ("t2", "Lecture 2", 2),
    ]
    by_id = {point.id: point for point in result.points}
    assert set(by_id) == {"p-vector", "p-matrix", "p-eigen"}
    assert by_id["p-matrix"].first_task_id == "t1"
    assert sorted({o.task_id for o in by_id["p-matrix"].occurrences}) == ["t1", "t2"]
    assert {(e.from_id, e.to_id) for e in result.edges} == {("p-vector", "p-matrix"), ("p-matrix", "p-eigen")}


def test_course_map_of_an_unknown_course_is_none_and_an_empty_course_is_empty(service, courses):
    courses.add("c1", "Empty")

    assert service.course_map("nope") is None
    empty = service.course_map("c1")
    assert (empty.notes, empty.points, empty.edges) == ([], [], [])


def test_course_map_reading_is_bounded(service, notes, knowledge, courses, monkeypatch):
    monkeypatch.setattr(map_service, "MAX_COURSE_NOTES", 2)
    courses.add("c1", "Big")
    for index in range(3):
        notes.add(f"n{index}", f"# N{index}\n", course="c1", mtime=index)

    result = service.course_map("c1")

    assert [n.task_id for n in result.notes] == ["n0", "n1"]
    assert result.notes_truncated is True


# --- global map ---


def test_global_map_holds_courses_and_prerequisite_edges_only(service, notes, knowledge, courses):
    courses.add("calc", "Calculus")
    courses.add("la", "Linear algebra", prerequisites=["calc"])
    courses.add("ml", "Machine learning", prerequisites=["la", "calc"])
    courses.add("art", "Art history")
    knowledge.add("p-vector", "vector")
    notes.add("t1", LECTURE_1, course="la")
    notes.add("t2", LECTURE_2, course="la")
    notes.add("t3", "# Loose\n")

    result = service.global_map()

    assert [(c.id, c.note_count) for c in result.courses] == [("calc", 0), ("la", 2), ("ml", 0), ("art", 0)]
    assert {(e.from_id, e.to_id) for e in result.edges} == {("calc", "la"), ("la", "ml"), ("calc", "ml")}
    assert result.uncategorized_note_count == 1
    assert not hasattr(result, "points")


def test_course_and_global_maps_ignore_waiting_suggestions(service, notes, knowledge, courses):
    courses.add("la", "Linear algebra")
    knowledge.add("p-vector", "vector")
    notes.add("t1", LECTURE_1, course="la")
    knowledge.waiting = [
        _waiting_suggestion("s-dot", "dot product"),
        _waiting_suggestion("s-space", "vector space"),
    ]

    course = service.course_map("la")
    glob = service.global_map()

    assert [point.id for point in course.points] == ["p-vector"]
    assert not hasattr(course, "suggestions")
    assert not hasattr(glob, "suggestions")
    assert knowledge.detail_reads == []
