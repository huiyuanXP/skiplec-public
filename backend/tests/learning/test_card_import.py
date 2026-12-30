"""CSV / Anki text import: parsing, per-row validation, preview, commit and dedupe."""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text

from app.auth.service import create_access_token
from app.core.config import settings
from app.core.db import engine
from app.kernel.artifacts import OpContext, write_context
from app.learning.card_export import export_cards
from app.learning.card_import import (
    MAX_IMPORT_BYTES,
    MAX_IMPORT_ROWS,
    ImportInputError,
    ImportTooLargeError,
    parse_cards,
)
from app.learning.models import KnowledgeKind, MasterySource
from app.learning.service import (
    ImportIdReusedError,
    ImportOutcome,
    ImportPlanChangedError,
    InvalidInputError,
    KnowledgeService,
)
from app.learning.source_match import normalize_key
from app.learning.store import KnowledgeStore, KnowledgeStoreError, PointState, PointUpsert
from app.main import app
from app.notes.course_store import SqlCourseStore
from tests.learning.conftest import commit_import

COURSE = "c0000000-0000-4000-8000-000000000001"
OTHER_COURSE = "c0000000-0000-4000-8000-000000000002"
THIRD_COURSE = "c0000000-0000-4000-8000-000000000003"
FOURTH_COURSE = "c0000000-0000-4000-8000-000000000004"
# The store method behind these tests keeps Data API coverage in the store contract and import store tests.
sqlalchemy_only = pytest.mark.parametrize("store", ["sqlalchemy"], indirect=True)
# Batched SQL, the response limit and UUID parameter binding belong to the Data API store.
data_api_only = pytest.mark.parametrize("store", ["data_api"], indirect=True)
CHANGED_MESSAGE = "Your knowledge points changed after the preview. Preview the file again."
REUSED_MESSAGE = "This import ID is already in use. Preview the file again."


@pytest.fixture
def service(store) -> KnowledgeService:
    return KnowledgeService(store)


@pytest.fixture
def user(users) -> str:
    return users[0]


def seed(store, user: str, term: str, definition: str = "Old", *, trashed: bool = False, **extra):
    fields = {"kind": None, "course_id": COURSE, **extra}
    point, _ = store.create_point(user, term=term, term_key=term.casefold(), definition=definition, **fields)
    if trashed:
        assert store.delete_point(user, point.id) is True
    return point


def holder(store, user: str, term: str):
    return store.term_holders(user, [term.casefold()])[term.casefold()]


def statuses(outcome) -> list[str]:
    return [row.status for row in outcome.plan.rows]


def confirmed(
    service: KnowledgeService,
    user: str,
    course_id: str,
    content: bytes,
    preview,
    *,
    import_id: str = "attempt-1",
    **options,
) -> ImportOutcome:
    return service.import_cards(
        user,
        course_id,
        content,
        commit=True,
        import_id=import_id,
        plan_version=preview.plan.plan_version,
        **options,
    )


@contextmanager
def route_client(store: KnowledgeStore, user: str, monkeypatch: pytest.MonkeyPatch) -> Iterator[tuple[TestClient, str]]:
    """A logged-in client served by the given store, with a course to import into."""
    monkeypatch.setattr("app.learning.knowledge_backend.get_knowledge_store", lambda: store)
    course = SqlCourseStore().create_course(user, "Physics").id
    client = TestClient(app)
    client.cookies.set(
        settings.AUTH_COOKIE_NAME,
        create_access_token(clerk_user_id=user, username=user.removeprefix("clerk_")),
    )
    try:
        yield client, course
    finally:
        with engine.begin() as connection:
            connection.execute(text("DELETE FROM courses WHERE clerk_user_id = :user"), {"user": user})


def test_comma_file_parses_front_back_and_tags():
    parsed = parse_cards(b"Gradient descent,Steepest descent method,ml math\nSoftmax,Normalized exponential,\n")

    assert parsed.total_rows == 2
    assert parsed.errors == ()
    assert [(row.line, row.term, row.definition, row.tags) for row in parsed.rows] == [
        (1, "Gradient descent", "Steepest descent method", "ml math"),
        (2, "Softmax", "Normalized exponential", ""),
    ]


def test_anki_tab_export_with_metadata_and_html_line_breaks():
    content = (
        b"#separator:Tab\n#html:true\n#tags column:3\n"
        b"  Gradient   descent \tSteepest descent<br>method\tml\n"
        b"Softmax\tNormalized exponential\n"
    )

    parsed = parse_cards(content)

    assert parsed.errors == ()
    assert [(row.line, row.term, row.definition, row.tags) for row in parsed.rows] == [
        (4, "Gradient descent", "Steepest descent<br>method", "ml"),
        (5, "Softmax", "Normalized exponential", ""),
    ]


def test_anki_legacy_metadata_lines_are_skipped_and_tab_rows_parse():
    content = (
        b"#separator:Tab\n#html:true\n#notetype:Basic\n#deck:Default\n#tags column:3\n"
        b"Gradient descent\tSteepest descent\tml\n"
        b"Softmax\tNormalized exponential\tml\n"
    )

    parsed = parse_cards(content)

    assert parsed.errors == ()
    assert [(row.term, row.definition, row.tags) for row in parsed.rows] == [
        ("Gradient descent", "Steepest descent", "ml"),
        ("Softmax", "Normalized exponential", "ml"),
    ]


def test_anki_declared_extra_columns_map_front_back_and_tags():
    content = (
        b"#separator:Tab\n#html:true\n#guid column:1\n#notetype column:2\n#deck column:3\n"
        b"#tags column:6\n#columns:Guid\tNotetype\tDeck\tFront\tBack\tTags\n"
        b"g1\tBasic\tDefault\tGradient descent\tSteepest descent\tml math\n"
        b"g2\tBasic\tDefault\tSoftmax\tNormalized exponential\t\n"
    )

    parsed = parse_cards(content)

    assert parsed.errors == ()
    assert [(row.term, row.definition, row.tags) for row in parsed.rows] == [
        ("Gradient descent", "Steepest descent", "ml math"),
        ("Softmax", "Normalized exponential", ""),
    ]


def test_anki_declared_columns_without_a_columns_header_use_non_metadata_fields():
    content = (
        b"#separator:Tab\n#notetype column:1\n#deck column:2\n#tags column:5\n"
        b"Basic\tDefault\tGradient descent\tSteepest descent\tml\n"
    )

    parsed = parse_cards(content)

    assert parsed.errors == ()
    assert [(row.term, row.definition, row.tags) for row in parsed.rows] == [
        ("Gradient descent", "Steepest descent", "ml")
    ]


def test_a_tab_inside_a_quoted_comma_field_keeps_the_comma_delimiter():
    content = b'Gradient descent,"Steepest descent\tmethod",ml\nSoftmax,Normalized exponential,ml\n'

    parsed = parse_cards(content)

    assert parsed.errors == ()
    assert [(row.term, row.definition, row.tags) for row in parsed.rows] == [
        ("Gradient descent", "Steepest descent\tmethod", "ml"),
        ("Softmax", "Normalized exponential", "ml"),
    ]


@pytest.mark.parametrize(
    ("content", "message"),
    [
        (b'Heat,"bad', "Line 1: a quotation mark is opened but never closed"),
        (b'Heat,"bad\nPower,"def2"', "Line 1: extra characters after the closing quotation mark"),
        (b'Heat,"good" ,tag', "Line 1: extra characters after the closing quotation mark"),
        (
            b'#separator:Tab\r\n#html:true\r\n\r\nWork\t"line 1\r\nline 2"\r\nHeat\t"bad\r\nPower\tdef2\r\n',
            "Line 6: a quotation mark is opened but never closed",
        ),
    ],
)
def test_malformed_quotes_reject_the_file_at_the_original_record_start(content: bytes, message: str) -> None:
    with pytest.raises(ImportInputError) as error:
        parse_cards(content)

    assert str(error.value) == message


def test_multiline_quotes_spanning_the_delimiter_sample_keep_record_start_lines() -> None:
    parsed = parse_cards(b'Heat\t"one\r\ntwo\r\nthree\r\nfour\r\nfive\r\nsix"\r\n\t"no\r\nfront"\r\nPower\tdef2')

    assert parsed.total_rows == 3
    assert [(row.line, row.term, row.definition) for row in parsed.rows] == [
        (1, "Heat", "one\ntwo\nthree\nfour\nfive\nsix"),
        (9, "Power", "def2"),
    ]
    assert [(error.line, error.message) for error in parsed.errors] == [(7, "Front is blank")]


def test_duplicate_rows_and_bad_rows_are_reported_while_good_rows_survive():
    content = (
        b"Gradient descent,Steepest descent,ml\n"
        b"gradient  descent,Steepest descent,ml\n"
        b"Softmax,,\n"
        b",Orphan back,\n"
        b"Too,Many,Columns,Here\n"
        b"Backprop,Chain rule,\n"
        b"Gradient descent,Another meaning,\n"
    )

    parsed = parse_cards(content)

    assert [(row.line, row.duplicate) for row in parsed.rows] == [(1, False), (2, True), (6, False)]
    assert [(error.line, error.message) for error in parsed.errors] == [
        (3, "Back is blank"),
        (4, "Front is blank"),
        (5, "Expected at most three columns (front, back, tags)"),
        (7, "Term already appears on line 1 with different content"),
    ]


def test_blank_lines_are_skipped_and_row_numbers_stay_true():
    parsed = parse_cards(b"\n G1 , D1 \n\nG2,D2\n")

    assert parsed.total_rows == 2
    assert [row.line for row in parsed.rows] == [2, 4]


def test_oversized_and_non_utf8_files_are_rejected():
    with pytest.raises(ImportTooLargeError):
        parse_cards(b"a" * (MAX_IMPORT_BYTES + 1))
    with pytest.raises(ImportInputError) as invalid:
        parse_cards(b"G1,\xff\xfe")

    assert invalid.value.__class__ is ImportInputError


def test_a_long_field_is_a_row_error_while_good_rows_survive():
    content = b"Good,Definition\nTerm," + b"x" * 150_000 + b"\n"

    parsed = parse_cards(content)

    assert [(row.line, row.term) for row in parsed.rows] == [(1, "Good")]
    assert [(error.line, error.message) for error in parsed.errors] == [(2, "Back exceeds 2000 characters")]


@sqlalchemy_only
def test_nul_bytes_are_row_errors_and_never_reach_the_store(service, store, user):
    content = b"Gradient descent,Steepest descent,ml\nBad,Def\x00nul,\nBackprop,Chain rule,\n"

    preview = service.import_cards(user, COURSE, content)

    assert [(error.line, error.message) for error in preview.plan.errors] == [(2, "Contains a NUL character")]
    assert (preview.plan.new_rows, preview.plan.error_rows) == (2, 1)
    committed = confirmed(service, user, COURSE, content, preview)
    assert (committed.created, committed.imported) == (2, 2)
    assert {point.term for point in store.list_points(user)} == {"Gradient descent", "Backprop"}


def test_the_row_limit_is_enforced():
    content = "".join(f"Term {index},Definition {index}\n" for index in range(MAX_IMPORT_ROWS + 1)).encode()

    with pytest.raises(ImportInputError):
        parse_cards(content)


def test_columns_kind_course_and_course_id_are_parsed_and_flagged():
    content = (
        b"#separator:Comma\n#columns:front,back,tags,kind,course,course_id\n"
        b'Gradient descent,"Steepest, descent",ml,memory,Physics,c1\n'
        b"Softmax,,,concept,,\n"
    )

    parsed = parse_cards(content)

    assert parsed.errors == ()
    assert (parsed.has_kinds, parsed.has_courses) == (True, True)
    assert [(row.term, row.definition, row.tags, row.kind, row.course, row.course_id) for row in parsed.rows] == [
        ("Gradient descent", "Steepest, descent", "ml", KnowledgeKind.MEMORY, "Physics", "c1"),
        ("Softmax", "", "", KnowledgeKind.CONCEPT, None, None),
    ]


def test_files_without_a_kind_column_keep_the_existing_blank_back_and_strip_rules():
    parsed = parse_cards(b"Good,  trimmed  ,ml\nBlank,   ,ml\n")

    assert [(row.line, row.term, row.definition, row.kind, row.course, row.course_id) for row in parsed.rows] == [
        (1, "Good", "trimmed", None, None, None)
    ]
    assert [(error.line, error.message) for error in parsed.errors] == [(2, "Back is blank")]
    assert (parsed.has_kinds, parsed.has_courses) == (False, False)


def test_a_course_column_alone_sets_has_courses():
    parsed = parse_cards(b"#columns:front,back,course\nAlpha,Back,Physics\n")

    assert parsed.errors == ()
    assert (parsed.has_kinds, parsed.has_courses) == (False, True)
    assert [(row.term, row.course, row.course_id) for row in parsed.rows] == [("Alpha", "Physics", None)]


@pytest.mark.parametrize("kind_cell", [b"recall", b" memory "])
def test_kind_column_rejects_unknown_values_and_accepts_empty_and_trimmed_known_values(kind_cell: bytes):
    content = b"#columns:front,back,kind\n" + b"Bad,Def," + kind_cell + b"\nGood,Def,\n"

    parsed = parse_cards(content)

    if kind_cell == b" memory ":
        assert parsed.errors == ()
        assert [(row.term, row.kind) for row in parsed.rows] == [("Bad", KnowledgeKind.MEMORY), ("Good", None)]
    else:
        assert [(row.line, row.term, row.kind) for row in parsed.rows] == [(3, "Good", None)]
        assert [(error.line, error.message) for error in parsed.errors] == [(2, "Unknown kind: recall")]


def test_definition_keeps_whitespace_newlines_and_unusual_separators_with_a_kind_column():
    content = (
        b"#columns:front,back,kind\r\n"
        b'Heat,"  line one\r\nline two  ",concept\r\n'
        b'Dash,"a\rb\xe2\x80\xa8c\x0bd",\r\n'
        b"Tabs,\tcol\t\t,memory\r\n"
        b"Blank,,concept\r\n"
    )

    parsed = parse_cards(content)

    assert parsed.errors == ()
    assert [(row.term, row.definition, row.kind) for row in parsed.rows] == [
        ("Heat", "  line one\nline two  ", KnowledgeKind.CONCEPT),
        ("Dash", "a\rb\u2028c\x0bd", None),
        ("Tabs", "\tcol\t\t", KnowledgeKind.MEMORY),
        ("Blank", "", KnowledgeKind.CONCEPT),
    ]


def test_same_file_duplicates_compare_kind_and_course():
    content = (
        b"#separator:Comma\n#columns:front,back,kind,course,course_id\n"
        b"Heat,Def,concept,Physics,c1\n"
        b"heat,Def,memory,Physics,c1\n"
        b"Heat,Def,concept,Physics,c1\n"
        b"Heat,Def,concept,Chemistry,c1\n"
        b"Heat,Def,concept,Physics,c2\n"
    )

    parsed = parse_cards(content)

    assert [(row.line, row.duplicate) for row in parsed.rows] == [(3, False), (5, True)]
    assert [(error.line, error.message) for error in parsed.errors] == [
        (4, "Term already appears on line 3 with different content"),
        (6, "Term already appears on line 3 with different content"),
        (7, "Term already appears on line 3 with different content"),
    ]


def test_preview_reports_counts_without_writing_and_commit_imports_good_rows(service, store, user):
    content = (
        b"Gradient descent,Steepest descent,ml\n"
        b"gradient  descent,Steepest descent,ml\n"
        b"Softmax,,\n"
        b"Backprop,Chain rule,\n"
    )

    preview = service.import_cards(user, COURSE, content)

    assert preview.imported == 0
    assert isinstance(preview.plan.plan_version, str) and len(preview.plan.plan_version) == 64
    assert (preview.plan.total_rows, preview.plan.new_rows, preview.plan.duplicate_rows, preview.plan.error_rows) == (
        4,
        2,
        1,
        1,
    )
    assert [(row.line, row.status) for row in preview.plan.rows] == [
        (1, "new"),
        (2, "duplicate"),
        (4, "new"),
    ]
    assert [(error.line, error.message) for error in preview.plan.errors] == [(3, "Back is blank")]
    assert store.list_points(user) == []

    committed = confirmed(service, user, COURSE, content, preview)

    assert committed.imported == 2
    assert (committed.created, committed.updated) == (2, 0)
    points = {point.term: point for point in store.list_points(user)}
    assert set(points) == {"Gradient descent", "Backprop"}
    assert points["Gradient descent"].course_id == COURSE
    assert points["Gradient descent"].tags == "ml"
    assert points["Gradient descent"].definition == "Steepest descent"
    assert points["Backprop"].tags == ""


@sqlalchemy_only
def test_a_confirmed_import_requires_an_import_id_and_a_plan_version(service, store, user):
    preview = service.import_cards(user, COURSE, b"Alpha,First\n")

    with pytest.raises(InvalidInputError):
        service.import_cards(user, COURSE, b"Alpha,First\n", commit=True, plan_version=preview.plan.plan_version)
    with pytest.raises(InvalidInputError):
        service.import_cards(user, COURSE, b"Alpha,First\n", commit=True, import_id="attempt-1")
    assert store.list_points(user) == []


@sqlalchemy_only
def test_committing_a_known_file_again_reports_duplicates_and_writes_nothing(service, store, user):
    content = b"Gradient descent,Steepest descent,ml\nBackprop,Chain rule,\n"
    commit_import(service, user, COURSE, content)

    repeated = commit_import(service, user, COURSE, content)

    assert (repeated.created, repeated.updated, repeated.imported) == (0, 0, 0)
    assert repeated.plan.duplicate_rows == 2
    assert len(store.list_points(user)) == 2


@data_api_only
def test_uuid_shaped_terms_round_trip(service, store, user):
    term = "12345678-1234-4123-8123-123456789abc"
    content = f"{term},Definition\nOther,Back\n".encode()

    committed = commit_import(service, user, COURSE, content)

    assert (committed.created, committed.updated) == (2, 0)
    points = {point.term: point for point in store.list_points(user)}
    assert set(points) == {term, "Other"}
    assert points[term].term_key == term
    assert points[term].course_id == COURSE


@sqlalchemy_only
def test_keeping_leaves_existing_and_trashed_points_as_they_are(service, store, user):
    existing = seed(store, user, "Existing", kind=KnowledgeKind.MEMORY, course_id=OTHER_COURSE, tags="mine")
    store.change_state(
        user,
        existing.id,
        lambda _: PointState(
            mastery=80, mastery_source=MasterySource.MANUAL, reset_at=None, review_step=2, next_review_at=None
        ),
    )
    seed(store, user, "Trashed", trashed=True, tags="mine")
    before = (store.get_point(user, existing.id), holder(store, user, "Trashed"))
    content = b"Existing,New,file\nTrashed,New,file\nFresh,New,file\n"

    preview = service.import_cards(user, COURSE, content)
    committed = confirmed(service, user, COURSE, content, preview)

    assert statuses(preview) == ["kept", "trashed", "new"]
    assert committed.plan == preview.plan
    plan = committed.plan
    assert (plan.new_rows, plan.kept_rows, plan.trashed_rows, plan.update_rows, plan.restore_rows) == (1, 1, 1, 0, 0)
    assert (committed.created, committed.updated, committed.imported) == (1, 0, 1)
    assert (store.get_point(user, existing.id), holder(store, user, "Trashed")) == before
    assert {point.term for point in store.list_points(user)} == {"Existing", "Fresh"}


@sqlalchemy_only
def test_updating_rewrites_existing_points_and_restores_trashed_ones(service, store, user):
    existing = seed(store, user, "Existing", tags="ml")
    moved = seed(store, user, "Moved", "New", course_id=OTHER_COURSE, tags="ml dl")
    trashed = seed(store, user, "Trashed", trashed=True)
    seed(store, user, "Same", "New", tags="ml dl")
    content = b"Existing,New,ml dl\nMoved,New,ml dl\nTrashed,New,ml dl\nSame,New,ml dl\n"

    preview = service.import_cards(user, COURSE, content, on_existing="update")
    committed = confirmed(service, user, COURSE, content, preview, on_existing="update")

    assert statuses(preview) == ["update", "update", "restore", "duplicate"]
    assert committed.plan == preview.plan
    plan = committed.plan
    assert (plan.new_rows, plan.update_rows, plan.restore_rows, plan.duplicate_rows) == (0, 2, 1, 1)
    assert (committed.created, committed.updated, committed.imported) == (0, 3, 3)
    points = {point.term: point for point in store.list_points(user)}
    assert [points[term].id for term in ("Existing", "Moved", "Trashed")] == [existing.id, moved.id, trashed.id]
    for point in points.values():
        assert (point.definition, point.tags, point.course_id) == ("New", "ml dl", COURSE)


@sqlalchemy_only
def test_a_resent_confirmation_returns_the_first_result_and_leaves_later_edits(service, store, user):
    edited = seed(store, user, "Existing", "Old")
    seed(store, user, "Trashed", trashed=True)
    seed(store, user, "Same", "New")
    content = b"Existing,New\nTrashed,New\nSame,New\nFresh,New\n"
    preview = service.import_cards(user, COURSE, content, on_existing="update")
    options = {"on_existing": "update", "import_id": "attempt-1"}

    with write_context(OpContext("user", "importer")):
        first = confirmed(service, user, COURSE, content, preview, **options)
    current = store.get_point(user, edited.id)
    store.update_point(
        user, edited.id, base_version=current.version, term=None, term_key=None, kind=None, definition="user edit"
    )
    stored = store.list_points(user)
    with write_context(OpContext("user", "importer")):
        resent = confirmed(service, user, COURSE, content, preview, **options)

    assert (statuses(first), (first.created, first.updated)) == (
        ["update", "restore", "duplicate", "new"],
        (1, 2),
    )
    assert resent.plan == first.plan
    assert (resent.created, resent.updated, resent.imported) == (first.created, first.updated, first.imported)
    assert store.list_points(user) == stored
    assert store.get_point(user, edited.id).definition == "user edit"
    fresh = next(point for point in stored if point.term == "Fresh")
    assert fresh.writer is not None and fresh.writer.writer_id == "importer"


@sqlalchemy_only
def test_reusing_an_import_id_for_another_request_is_refused(service, store, user):
    content = b"Alpha,First\n"
    preview = service.import_cards(user, COURSE, content)
    confirmed(service, user, COURSE, content, preview, import_id="attempt-1")
    other_content = b"Beta,Second\n"
    other_preview = service.import_cards(user, COURSE, other_content)

    with pytest.raises(ImportIdReusedError, match=REUSED_MESSAGE):
        confirmed(service, user, COURSE, other_content, other_preview, import_id="attempt-1")
    assert {point.term for point in store.list_points(user)} == {"Alpha"}


@sqlalchemy_only
def test_a_point_trashed_after_the_preview_rejects_the_confirmation(service, store, user):
    content = b"Energy,Imported\n"
    existing = seed(store, user, "Energy", "Original")
    preview = service.import_cards(user, COURSE, content, on_existing="update")
    assert store.delete_point(user, existing.id) is True
    before_points = store.list_points(user)
    before_holders = store.term_holders(user, ["energy"])

    with pytest.raises(ImportPlanChangedError, match=CHANGED_MESSAGE):
        confirmed(service, user, COURSE, content, preview, on_existing="update")

    assert store.list_points(user) == before_points
    assert store.term_holders(user, ["energy"]) == before_holders


@sqlalchemy_only
def test_a_change_after_the_preview_rejects_the_stale_plan_and_a_fresh_preview_commits(service, store, user):
    energy = seed(store, user, "Energy", "old energy")
    heat = seed(store, user, "Heat", "same")
    power = seed(store, user, "Power", "old power")
    content = b"Energy,new energy\nHeat,same\nPower,new power\n"
    preview = service.import_cards(user, COURSE, content, on_existing="update")
    assert statuses(preview) == ["update", "duplicate", "update"]
    current = store.get_point(user, heat.id)
    store.update_point(
        user, heat.id, base_version=current.version, term=None, term_key=None, kind=None, definition="user edit"
    )
    before = [store.get_point(user, point.id) for point in (energy, heat, power)]

    with pytest.raises(ImportPlanChangedError, match=CHANGED_MESSAGE):
        confirmed(service, user, COURSE, content, preview, on_existing="update")

    assert [store.get_point(user, point.id) for point in (energy, heat, power)] == before

    fresh = service.import_cards(user, COURSE, content, on_existing="update")
    assert statuses(fresh) == ["update", "update", "update"]
    assert fresh.plan.plan_version != preview.plan.plan_version
    committed = confirmed(service, user, COURSE, content, fresh, on_existing="update")
    assert (committed.created, committed.updated, committed.imported) == (0, 3, 3)
    points = {point.term: point for point in store.list_points(user)}
    assert {term: (points[term].definition, points[term].course_id) for term in points} == {
        "Energy": ("new energy", COURSE),
        "Heat": ("same", COURSE),
        "Power": ("new power", COURSE),
    }


@sqlalchemy_only
def test_a_term_created_after_the_plan_rejects_the_confirmation_without_writing(service, store, user, monkeypatch):
    existing = seed(store, user, "Existing", tags="mine")
    before = store.get_point(user, existing.id)
    content = b"Existing,New,file\nFresh,New\n"
    monkeypatch.setattr(store, "term_holders", lambda *_args: {})
    preview = service.import_cards(user, COURSE, content)

    with pytest.raises(ImportPlanChangedError, match=CHANGED_MESSAGE):
        confirmed(service, user, COURSE, content, preview)

    assert store.get_point(user, existing.id) == before
    assert {point.term for point in store.list_points(user)} == {"Existing"}


@sqlalchemy_only
def test_new_and_restored_points_share_the_point_limit(service, store, user, monkeypatch):
    monkeypatch.setattr("app.learning.service.MAX_POINTS_PER_USER", 2)
    seed(store, user, "Existing")
    seed(store, user, "Trashed", trashed=True)
    content = b"Existing,New\nTrashed,New\nFresh,New\n"
    options = {"on_existing": "update"}

    preview = service.import_cards(user, COURSE, content, **options)
    committed = confirmed(service, user, COURSE, content, preview, **options)
    resent = confirmed(service, user, COURSE, content, preview, **options)

    assert statuses(preview) == ["update", "restore"]
    assert [(error.line, error.message) for error in preview.plan.errors] == [
        (3, "A user can hold at most 2 knowledge points")
    ]
    assert committed.plan == preview.plan
    assert committed.imported == 2
    assert (resent.imported, resent.plan.errors) == (2, committed.plan.errors)
    assert len(store.list_points(user)) == 2


@sqlalchemy_only
def test_the_endpoint_takes_the_conflict_choice_and_the_import_id(store, user, monkeypatch):
    content = b"Existing,New\nTrashed,New\n"
    with route_client(store, user, monkeypatch) as (client, course):
        seed(store, user, "Existing", course_id=course)
        seed(store, user, "Trashed", trashed=True, course_id=course)

        def post(**data):
            return client.post(
                "/api/knowledge/import",
                files={"file": ("cards.csv", content, "text/csv")},
                data={"course_id": course, **data},
            )

        kept = post()
        update_preview = post(on_existing="update")
        plan_version = update_preview.json()["plan"]["plan_version"]
        first = post(commit="true", on_existing="update", import_id="attempt-1", plan_version=plan_version)
        resent = post(commit="true", on_existing="update", import_id="attempt-1", plan_version=plan_version)

        assert [row["status"] for row in kept.json()["plan"]["rows"]] == ["kept", "trashed"]
        assert (kept.json()["plan"]["kept_rows"], kept.json()["plan"]["trashed_rows"]) == (1, 1)
        assert update_preview.status_code == 200, update_preview.text
        assert [row["status"] for row in update_preview.json()["plan"]["rows"]] == ["update", "restore"]
        assert first.status_code == 200, first.text
        assert (first.json()["updated"], first.json()["plan"]["restore_rows"]) == (2, 1)
        assert [resent.json()[key] for key in ("created", "updated", "imported")] == [
            first.json()[key] for key in ("created", "updated", "imported")
        ]
        assert resent.json()["plan"]["rows"] == first.json()["plan"]["rows"]
        assert [row["status"] for row in resent.json()["plan"]["rows"]] == ["update", "restore"]
        assert post(on_existing="replace").status_code == 422
        assert post(import_id="x" * 65).status_code == 422
        malformed = client.post(
            "/api/knowledge/import",
            files={"file": ("cards.csv", b'Heat,"bad', "text/csv")},
            data={"course_id": course},
        )
        assert malformed.status_code == 422
        assert malformed.json()["detail"] == "Line 1: a quotation mark is opened but never closed"


@sqlalchemy_only
def test_reusing_an_import_id_at_the_endpoint_returns_409_with_its_code(store, user, monkeypatch):
    content = b"Alpha,First\n"
    other_content = b"Beta,Second\n"
    with route_client(store, user, monkeypatch) as (client, course):

        def post(body, **data):
            return client.post(
                "/api/knowledge/import",
                files={"file": ("cards.csv", body, "text/csv")},
                data={"course_id": course, **data},
            )

        first_preview = post(content)
        confirmed_response = post(
            content,
            commit="true",
            import_id="attempt-1",
            plan_version=first_preview.json()["plan"]["plan_version"],
        )
        other_preview = post(other_content)

        reused = post(
            other_content,
            commit="true",
            import_id="attempt-1",
            plan_version=other_preview.json()["plan"]["plan_version"],
        )

        assert confirmed_response.status_code == 200, confirmed_response.text
        assert reused.status_code == 409
        assert reused.json()["detail"] == {"code": "import_id_reused", "message": REUSED_MESSAGE}
        assert [point.term for point in store.list_points(user)] == ["Alpha"]


@sqlalchemy_only
def test_a_changed_holder_at_the_endpoint_returns_409_import_plan_changed(store, user, monkeypatch):
    content = b"Energy,Imported\n"
    with route_client(store, user, monkeypatch) as (client, course):
        energy = seed(store, user, "Energy", "Original", course_id=course)

        def post(**data):
            return client.post(
                "/api/knowledge/import",
                files={"file": ("cards.csv", content, "text/csv")},
                data={"course_id": course, "on_existing": "update", **data},
            )

        preview = post()
        plan_version = preview.json()["plan"]["plan_version"]
        current = store.get_point(user, energy.id)
        store.update_point(
            user, energy.id, base_version=current.version, term=None, term_key=None, kind=None, definition="Elsewhere"
        )

        response = post(commit="true", import_id="attempt-1", plan_version=plan_version)

        assert response.status_code == 409
        assert response.json()["detail"] == {"code": "import_plan_changed", "message": CHANGED_MESSAGE}
        assert store.get_point(user, energy.id).definition == "Elsewhere"


@data_api_only
def test_a_full_size_file_previews_and_commits_every_row(service, store, user):
    content = "".join(f"Term {index},Definition {index}\n" for index in range(MAX_IMPORT_ROWS)).encode()

    preview = service.import_cards(user, COURSE, content)

    assert preview.plan.total_rows == MAX_IMPORT_ROWS
    assert preview.plan.new_rows == MAX_IMPORT_ROWS
    assert len(preview.plan.rows) == MAX_IMPORT_ROWS
    assert [row.line for row in preview.plan.rows] == list(range(1, MAX_IMPORT_ROWS + 1))
    committed = confirmed(service, user, COURSE, content, preview)
    assert (committed.created, committed.imported) == (MAX_IMPORT_ROWS, MAX_IMPORT_ROWS)
    assert len(store.list_points(user)) == MAX_IMPORT_ROWS


@data_api_only
def test_existing_points_over_a_hundred_are_looked_up_in_batches(service, store, user):
    for index in range(120):
        store.create_point(user, term=f"Term {index}", term_key=f"term {index}", kind=None, definition=f"Old {index}")
    content = "".join(f"Term {index},New {index}\n" for index in range(120)).encode()

    result = commit_import(service, user, COURSE, content, on_existing="update")

    assert (result.plan.update_rows, result.updated) == (120, 120)
    assert all(point.course_id == COURSE for point in store.list_points(user))


@pytest.mark.parametrize("change", ["course", "tags", "trash", "new_term"], ids=["course", "tags", "trash", "new term"])
def test_a_holder_changed_after_the_preview_rejects_the_confirmation(service, store, user, change):
    term = "New" if change == "new_term" else "Energy"
    content = f"{term},Imported\n".encode()
    existing = None if change == "new_term" else seed(store, user, "Energy", "Original")
    preview = service.import_cards(user, COURSE, content, on_existing="update")
    if existing is None:
        seed(store, user, "New", "Elsewhere")
    else:
        current = store.get_point(user, existing.id)
        if change == "course":
            store.import_points(
                user,
                [
                    PointUpsert(
                        current.id,
                        current.term,
                        current.term_key,
                        current.definition,
                        course_id=OTHER_COURSE,
                        tags=current.tags,
                    )
                ],
                expected=store.term_holders(user, [current.term_key]),
            )
        elif change == "tags":
            store.import_points(
                user,
                [
                    PointUpsert(
                        current.id,
                        current.term,
                        current.term_key,
                        current.definition,
                        course_id=current.course_id,
                        tags="elsewhere",
                    )
                ],
                expected=store.term_holders(user, [current.term_key]),
            )
        else:
            assert store.delete_point(user, existing.id) is True
    before_points = store.list_points(user)
    before_holders = store.term_holders(user, [term.casefold()])

    with pytest.raises(ImportPlanChangedError, match=CHANGED_MESSAGE):
        confirmed(service, user, COURSE, content, preview, on_existing="update")

    assert store.list_points(user) == before_points
    assert store.term_holders(user, [term.casefold()]) == before_holders


def test_endpoint_rejects_unclosed_quotes_after_200_rows(
    store: KnowledgeStore, user: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    content = b"".join(f"Term {i},Definition {i}\n".encode() for i in range(200))
    content += b'Heat,"bad\nPower,def2\nEnergy,def3\n'

    with route_client(store, user, monkeypatch) as (client, course):
        for options in ({}, {"commit": "true", "import_id": "attempt-1", "plan_version": "0" * 64}):
            response = client.post(
                "/api/knowledge/import",
                files={"file": ("cards.csv", content, "text/csv")},
                data={"course_id": course, **options},
            )
            assert response.status_code == 422
            assert response.json()["detail"] == "Line 201: a quotation mark is opened but never closed"
            assert store.list_points(user) == []


def test_a_failed_batch_commit_leaves_no_partial_rows_and_a_retry_with_the_same_id_succeeds(
    service, store, user, monkeypatch
):
    original = store.import_points

    def fail(clerk_user_id, rows, **_options):
        raise KnowledgeStoreError("write failed")

    monkeypatch.setattr(store, "import_points", fail)
    content = b"Alpha,First\nBeta,Second\n"
    preview = service.import_cards(user, COURSE, content)

    with pytest.raises(KnowledgeStoreError):
        confirmed(service, user, COURSE, content, preview, import_id="attempt-1")

    assert store.list_points(user) == []
    assert store.import_receipt(user, "attempt-1") is None
    monkeypatch.setattr(store, "import_points", original)
    retried = confirmed(service, user, COURSE, content, preview, import_id="attempt-1")
    assert (retried.created, retried.imported) == (2, 2)
    assert len(store.list_points(user)) == 2


def test_a_file_without_course_columns_requires_a_course(service, store, user):
    content = b"Alpha,First\n"

    with pytest.raises(InvalidInputError, match="Choose a course for this file"):
        service.import_cards(user, None, content)
    with pytest.raises(InvalidInputError, match="Choose a course for this file"):
        service.import_cards(user, None, content, commit=True, import_id="attempt-1", plan_version="0" * 64)
    assert store.list_points(user) == []


def test_file_courses_resolve_by_id_then_unique_name_and_report_unknown_courses(service, store, user):
    courses = {
        COURSE: "Physics",
        OTHER_COURSE: "Chemistry",
        THIRD_COURSE: "Biology",
        FOURTH_COURSE: " Biology ",
    }
    content = (
        b"#separator:Comma\n#columns:front,back,course,course_id\n"
        b"By id,Def,Physics," + OTHER_COURSE.encode() + b"\n"
        b"Only id,Def,," + OTHER_COURSE.encode() + b"\n"
        b"By name,Def,Physics,\n"
        b"Ambiguous name,Def,Biology,\n"
        b"Unknown name,Def,History,\n"
        b"Unknown id,Def,,missing-id\n"
        b"Both unknown,Def,History,missing-id\n"
        b"No course,Def,,\n"
    )

    preview = service.import_cards(user, None, content, courses=courses)

    assert preview.plan.errors == ()
    assert statuses(preview) == ["new"] * 8
    assert preview.plan.unknown_courses == ("Biology", "History", "missing-id")
    assert [row.course for row in preview.plan.rows] == [
        "Chemistry",
        "Chemistry",
        "Physics",
        None,
        None,
        None,
        None,
        None,
    ]
    committed = confirmed(service, user, None, content, preview, courses=courses)

    assert committed.created == 8
    points = {point.term: point for point in store.list_points(user)}
    assert {term: point.course_id for term, point in points.items()} == {
        "By id": OTHER_COURSE,
        "Only id": OTHER_COURSE,
        "By name": COURSE,
        "Ambiguous name": None,
        "Unknown name": None,
        "Unknown id": None,
        "Both unknown": None,
        "No course": None,
    }


def test_a_specified_course_puts_every_row_in_it_and_ignores_file_courses(service, store, user):
    content = (
        b"#columns:front,back,course,course_id\n"
        b"Alpha,First,Physics," + OTHER_COURSE.encode() + b"\n"
        b"Beta,Second,Unknown,missing-id\n"
    )

    preview = service.import_cards(user, COURSE, content, courses={COURSE: "Physics", OTHER_COURSE: "Chemistry"})

    assert preview.plan.unknown_courses == ()
    assert [row.course for row in preview.plan.rows] == ["Physics", "Physics"]
    committed = confirmed(
        service, user, COURSE, content, preview, courses={COURSE: "Physics", OTHER_COURSE: "Chemistry"}
    )
    assert committed.created == 2
    assert all(point.course_id == COURSE for point in store.list_points(user))


@pytest.mark.parametrize("changed", ["renamed", "deleted"], ids=["rename", "delete"])
def test_a_course_change_after_the_preview_rejects_the_confirmation(service, store, user, changed):
    content = b"#columns:front,back,course\nAlpha,First,Physics\n"
    courses = {COURSE: "Physics"}
    preview = service.import_cards(user, None, content, courses=courses)
    after = {COURSE: "Mechanics"} if changed == "renamed" else {}

    with pytest.raises(ImportPlanChangedError, match=CHANGED_MESSAGE):
        confirmed(service, user, None, content, preview, courses=after)

    assert store.list_points(user) == []
    fresh = service.import_cards(user, None, content, courses=after)
    assert fresh.plan.plan_version != preview.plan.plan_version
    assert [row.status for row in fresh.plan.rows] == ["new"]


def test_a_resent_confirmation_replays_the_courses_recorded_first(service, store, user):
    content = b"#columns:front,back,course\nAlpha,First,Physics\nBeta,Second,Nope\n"
    courses = {COURSE: "Physics"}
    preview = service.import_cards(user, None, content, courses=courses)
    first = confirmed(service, user, None, content, preview, courses=courses)
    stored = store.list_points(user)

    resent = confirmed(service, user, None, content, preview, courses={COURSE: "Renamed"})

    assert resent.plan == first.plan
    assert resent.plan.unknown_courses == ("Nope",)
    assert [row.course for row in resent.plan.rows] == ["Physics", None]
    assert (resent.created, resent.updated, resent.imported) == (first.created, first.updated, first.imported)
    assert store.list_points(user) == stored


def test_a_kind_column_writes_kind_and_counts_kind_changes_as_updates(service, store, user):
    seed(store, user, "Energy", "Same", kind=KnowledgeKind.CONCEPT, course_id=COURSE)
    seed(store, user, "Power", "Same", kind=KnowledgeKind.PROCEDURE, course_id=COURSE)
    content = (
        b"#columns:front,back,kind,course_id\n"
        b"Energy,Same,memory," + COURSE.encode() + b"\n"
        b"Power,Same,," + COURSE.encode() + b"\n"
        b"Fresh,New,design," + COURSE.encode() + b"\n"
    )
    courses = {COURSE: "Physics"}

    preview = service.import_cards(user, None, content, courses=courses, on_existing="update")
    committed = confirmed(service, user, None, content, preview, courses=courses, on_existing="update")

    assert statuses(preview) == ["update", "duplicate", "new"]
    assert [row.kind for row in preview.plan.rows] == [
        KnowledgeKind.MEMORY,
        None,
        KnowledgeKind.DESIGN,
    ]
    points = {point.term: point for point in store.list_points(user)}
    assert {term: (point.kind, point.definition) for term, point in points.items()} == {
        "Energy": (KnowledgeKind.MEMORY, "Same"),
        "Power": (KnowledgeKind.PROCEDURE, "Same"),
        "Fresh": (KnowledgeKind.DESIGN, "New"),
    }
    assert committed.plan == preview.plan


def test_an_unmatched_file_course_keeps_existing_courses_and_gives_new_rows_none(service, store, user):
    updated = seed(store, user, "Updated", "Old", course_id=OTHER_COURSE, tags="")
    unchanged = seed(store, user, "Unchanged", "Same", course_id=OTHER_COURSE, tags="")
    restored = seed(store, user, "Restored", "Old", course_id=OTHER_COURSE, trashed=True, tags="")
    content = (
        b"#columns:front,back,course\n"
        b"Updated,New,Missing\n"
        b"Unchanged,Same,Missing\n"
        b"Restored,New,Missing\n"
        b"Fresh,New,Missing\n"
    )
    courses = {OTHER_COURSE: "History"}

    preview = service.import_cards(user, None, content, courses=courses, on_existing="update")
    committed = confirmed(service, user, None, content, preview, courses=courses, on_existing="update")

    assert statuses(preview) == ["update", "duplicate", "restore", "new"]
    assert preview.plan.unknown_courses == ("Missing",)
    assert [row.course for row in preview.plan.rows] == ["History", "History", "History", None]
    assert committed.plan == preview.plan
    assert (committed.created, committed.updated) == (1, 2)
    assert store.get_point(user, updated.id).course_id == OTHER_COURSE
    assert store.get_point(user, unchanged.id).course_id == OTHER_COURSE
    assert store.get_point(user, restored.id).course_id == OTHER_COURSE
    points = {point.term: point for point in store.list_points(user)}
    assert points["Fresh"].course_id is None


def test_an_empty_file_course_clears_course_on_update_and_restore(service, store, user):
    existing = seed(store, user, "Existing", "New", course_id=OTHER_COURSE, tags="")
    trashed = seed(store, user, "Trashed", "New", course_id=OTHER_COURSE, trashed=True, tags="")
    content = b"#columns:front,back,course\nExisting,New,\nTrashed,New,\n"

    preview = service.import_cards(user, None, content, courses={OTHER_COURSE: "History"}, on_existing="update")
    committed = confirmed(service, user, None, content, preview, courses={OTHER_COURSE: "History"}, on_existing="update")

    assert statuses(preview) == ["update", "restore"]
    assert [row.course for row in preview.plan.rows] == [None, None]
    assert committed.plan == preview.plan
    assert store.get_point(user, existing.id).course_id is None
    assert store.get_point(user, trashed.id).course_id is None


def test_import_points_unset_keeps_course_and_none_clears_it(store, users):
    user = users[0]
    point, _ = store.create_point(
        user, term="Alpha", term_key="alpha", kind=None, definition="First", course_id=COURSE, tags="tag"
    )

    store.import_points(
        user,
        [PointUpsert(point.id, "Alpha", "alpha", "First", tags="tag")],
        expected=store.term_holders(user, ["alpha"]),
    )
    assert store.get_point(user, point.id).course_id == COURSE

    store.import_points(
        user,
        [PointUpsert(point.id, "Alpha", "alpha", "First", course_id=None, tags="tag")],
        expected=store.term_holders(user, ["alpha"]),
    )
    assert store.get_point(user, point.id).course_id is None


def test_exported_points_round_trip_with_kind_course_and_tags(service, store, users):
    source, target = users
    courses = {COURSE: "Math, Physics", OTHER_COURSE: "History"}
    specs = [
        ('Alpha, "quoted"', 'Comma, "quote"\nnew line', KnowledgeKind.MEMORY, "ml math", COURSE),
        ("Beta", "", KnowledgeKind.CONCEPT, "", None),
        ("Gamma", "  padded \u2028definition  ", KnowledgeKind.PROCEDURE, "tag, with comma", OTHER_COURSE),
        ("Delta", "Simple", KnowledgeKind.DESIGN, "ml", COURSE),
    ]
    for term, definition, kind, tags, course_id in specs:
        store.create_point(
            source,
            term=term,
            term_key=normalize_key(term),
            kind=kind,
            definition=definition,
            course_id=course_id,
            tags=tags,
        )
    exported = b"\xef\xbb\xbf" + export_cards(store.list_points(source), courses).encode("utf-8")

    preview = service.import_cards(target, None, exported, courses=courses)
    assert preview.plan.errors == ()
    assert preview.plan.unknown_courses == ()
    committed = confirmed(service, target, None, exported, preview, courses=courses)

    assert committed.created == len(specs)
    imported = {point.term: point for point in store.list_points(target)}
    assert {term: (point.kind, point.definition, point.course_id, point.tags) for term, point in imported.items()} == {
        term: (kind, definition, course_id, tags) for term, definition, kind, tags, course_id in specs
    }

    repeated = commit_import(service, target, None, exported, courses=courses)
    assert (repeated.created, repeated.updated, repeated.imported) == (0, 0, 0)
    assert repeated.plan.duplicate_rows == len(specs)
    assert {point.term for point in store.list_points(target)} == {term for term, *_ in specs}


def test_the_endpoint_uses_the_courses_and_kinds_in_the_file(store, user, monkeypatch):
    content = (
        b"#columns:front,back,kind,course\n"
        b"Alpha,First,memory,Physics\n"
        b"Beta,Second,concept,Chemistry\n"
        b"Gamma,Third,,Nope\n"
    )
    with route_client(store, user, monkeypatch) as (client, physics):
        chemistry = SqlCourseStore().create_course(user, "Chemistry").id

        response = client.post(
            "/api/knowledge/import",
            files={"file": ("cards.csv", content, "text/csv")},
            data={},
        )

        assert response.status_code == 200, response.text
        plan = response.json()["plan"]
        assert plan["course_id"] is None
        assert plan["unknown_courses"] == ["Nope"]
        assert [row["course"] for row in plan["rows"]] == ["Physics", "Chemistry", None]
        assert [row["kind"] for row in plan["rows"]] == ["memory", "concept", None]
        committed = client.post(
            "/api/knowledge/import",
            files={"file": ("cards.csv", content, "text/csv")},
            data={"commit": "true", "import_id": "attempt-1", "plan_version": plan["plan_version"]},
        )
        assert committed.status_code == 200, committed.text
        points = {point.term: point for point in store.list_points(user)}
        assert {term: (point.kind, point.course_id) for term, point in points.items()} == {
            "Alpha": (KnowledgeKind.MEMORY, physics),
            "Beta": (KnowledgeKind.CONCEPT, chemistry),
            "Gamma": (KnowledgeKind.CONCEPT, None),
        }


def test_the_endpoint_requires_a_course_for_files_without_course_columns(store, user, monkeypatch):
    with route_client(store, user, monkeypatch) as (client, _course):
        response = client.post(
            "/api/knowledge/import",
            files={"file": ("cards.csv", b"Alpha,First\n", "text/csv")},
            data={},
        )
        explicit = client.post(
            "/api/knowledge/import",
            files={"file": ("cards.csv", b"Alpha,First\n", "text/csv")},
            data={"course_id": "not-a-uuid"},
        )

        assert response.status_code == 422
        assert response.json()["detail"] == "Choose a course for this file"
        assert explicit.status_code == 404
        assert store.list_points(user) == []


def test_the_endpoint_rejects_a_course_renamed_after_the_preview_and_replays_the_first_result(
    store, user, monkeypatch
):
    with route_client(store, user, monkeypatch) as (client, course):
        content = f"#columns:front,back,course_id\nAlpha,First,{course}\n".encode()

        def post(**data):
            return client.post(
                "/api/knowledge/import",
                files={"file": ("cards.csv", content, "text/csv")},
                data=data,
            )

        preview = post()
        assert preview.status_code == 200, preview.text
        assert [row["course"] for row in preview.json()["plan"]["rows"]] == ["Physics"]
        plan_version = preview.json()["plan"]["plan_version"]
        SqlCourseStore().update_course(user, course, name="Mechanics")

        stale = post(commit="true", import_id="attempt-1", plan_version=plan_version)
        assert stale.status_code == 409
        assert stale.json()["detail"] == {"code": "import_plan_changed", "message": CHANGED_MESSAGE}

        fresh = post()
        assert [row["course"] for row in fresh.json()["plan"]["rows"]] == ["Mechanics"]
        fresh_version = fresh.json()["plan"]["plan_version"]
        first = post(commit="true", import_id="attempt-1", plan_version=fresh_version)
        assert first.status_code == 200, first.text
        SqlCourseStore().update_course(user, course, name="Physics")

        resent = post(commit="true", import_id="attempt-1", plan_version=fresh_version)

        assert resent.status_code == 200, resent.text
        assert resent.json()["plan"] == first.json()["plan"]
        assert [row["course"] for row in resent.json()["plan"]["rows"]] == ["Mechanics"]
        assert len(store.list_points(user)) == 1
