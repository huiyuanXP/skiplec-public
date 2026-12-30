"""Export knowledge points to CSV and import the exported file back field for field."""

from __future__ import annotations

from datetime import UTC, datetime

from app.learning.card_export import HEADER, export_cards
from app.learning.card_import import parse_cards
from app.learning.models import KnowledgeKind, KnowledgePoint, MasterySource

COURSE = "c0000000-0000-4000-8000-000000000001"
OTHER_COURSE = "c0000000-0000-4000-8000-000000000002"
NOW = datetime(2026, 1, 2, 3, 4, 5, tzinfo=UTC)
KINDS = tuple(KnowledgeKind)


def point(
    term: str, definition: str = "Definition", *, kind: KnowledgeKind = KnowledgeKind.CONCEPT, **overrides
) -> KnowledgePoint:
    fields = {
        "id": f"point-{term}",
        "clerk_user_id": "user-1",
        "term": term,
        "term_key": term.casefold(),
        "kind": kind,
        "definition": definition,
        "mastery": 0,
        "mastery_source": MasterySource.COMPUTED,
        "reset_at": None,
        "review_step": 0,
        "next_review_at": None,
        "created_at": NOW,
        "updated_at": NOW,
        "tags": "",
        "course_id": None,
        **overrides,
    }
    return KnowledgePoint(**fields)


def test_export_writes_the_contract_header_and_quotes_every_field():
    content = export_cards([point("Alpha", "First")], {})

    assert content.startswith(HEADER)
    assert content.splitlines()[3] == '"Alpha","First","","concept","",""'


def test_export_sorts_rows_by_term_key():
    points = [point("beta"), point("Alpha"), point("gamma")]

    lines = export_cards(points, {}).splitlines()[3:]

    assert [line.split(",")[0] for line in lines] == ['"Alpha"', '"beta"', '"gamma"']


def test_exported_cards_import_back_with_every_field_equal():
    descriptions = {
        "with comma, quote and hash": '# note: value, with "quotes"',
        "multiline": "line one\nline two",
        "carriage return": "first\rsecond",
        "unicode separator": "before\u2028after",
        "vertical tab": "before\x0bafter",
        "outer spaces": "  padded definition  ",
        "tabs": "column\tseparated\tvalues",
        "formula": "$E = mc^2$ and =SUM(A1:A2)",
        "empty": "",
    }
    points = [
        point(term, definition, kind=KINDS[index % len(KINDS)], tags="tag, with comma", course_id=COURSE)
        for index, (term, definition) in enumerate(descriptions.items())
    ]
    points.append(
        point('Term with "quotes"', "Back with comma, too", kind=KnowledgeKind.DESIGN, course_id=OTHER_COURSE)
    )
    points.append(point("#starts with hash", "Back", kind=KnowledgeKind.PROCEDURE))
    courses = {COURSE: "Math, Physics", OTHER_COURSE: "History"}

    content = export_cards(points, courses)
    parsed = parse_cards(b"\xef\xbb\xbf" + content.encode("utf-8"))

    assert parsed.errors == ()
    assert parsed.has_kinds is True
    assert parsed.has_courses is True
    assert len(parsed.rows) == len(points)
    by_term = {row.term: row for row in parsed.rows}
    assert set(by_term) == {item.term for item in points}
    for expected in points:
        row = by_term[expected.term]
        assert row.term_key == expected.term_key
        assert row.definition == expected.definition
        assert row.tags == expected.tags
        assert row.kind == expected.kind
        assert row.course_id == (expected.course_id if expected.course_id in courses else None)
        assert row.course == (courses[expected.course_id] if expected.course_id in courses else None)


def test_a_course_missing_from_the_course_names_leaves_both_course_columns_blank():
    point_with_unknown_course = point("Orphan course", "Back", course_id=OTHER_COURSE)
    point_without_course = point("No course", "Back")

    content = export_cards([point_with_unknown_course, point_without_course], {COURSE: "Physics"})
    parsed = parse_cards(content.encode("utf-8"))

    assert parsed.errors == ()
    assert [(row.term, row.course, row.course_id) for row in parsed.rows] == [
        ("No course", None, None),
        ("Orphan course", None, None),
    ]


def test_file_saved_by_a_spreadsheet_keeps_its_columns() -> None:
    content = (
        "#separator:Comma,,,,,\r\n#html:false,,,,,\r\n#columns:front,back,tags,kind,course,course_id\r\n"
        "TLB,Caches page table entries,,memory,Operating systems,c1\r\n"
    )
    parsed = parse_cards(content.encode("utf-8-sig"))
    assert parsed.errors == ()
    [card] = parsed.rows
    assert (card.term, card.definition, card.course, card.course_id) == (
        "TLB",
        "Caches page table entries",
        "Operating systems",
        "c1",
    )
