"""Diffs and notices shown before an agent changes knowledge points."""

from __future__ import annotations

from dataclasses import replace
from datetime import UTC, datetime
from uuid import uuid4

import pytest

from app.auth.dependencies import CurrentUser
from app.kernel.operations import ALL_SCOPES, OperationCaller
from app.learning import knowledge_backend, knowledge_previews
from app.learning.knowledge_change_operations import (
    BulkUpdatePoints,
    DeletePoints,
    MergePoints,
    RestorePoints,
    UndoChange,
)
from app.learning.knowledge_operations import CreatePoint, UpdatePoint
from app.learning.models import KnowledgeKind, KnowledgePoint, MasterySource
from app.learning.point_changes import FieldChange, PointChange
from app.learning.source_match import normalize_key
from app.learning.store import TermHolder

USER = "clerk_previews"
COURSE = "course-1"
COURSE_NAME = "Operating systems"
VERSION = "v1"


class FakeStore:
    def __init__(self) -> None:
        self.live: dict[str, KnowledgePoint] = {}
        self.trash: dict[str, KnowledgePoint] = {}

    def add(self, term: str, **attributes) -> KnowledgePoint:
        point = make_point(term, **attributes)
        self.live[point.id] = point
        return point

    def get_point(self, clerk_user_id: str, point_id: str) -> KnowledgePoint | None:
        return self.live.get(point_id)

    def get_points(
        self, clerk_user_id: str, point_ids, trashed: bool = False
    ) -> list[KnowledgePoint]:
        source = self.trash if trashed else self.live
        return [source[point_id] for point_id in dict.fromkeys(point_ids) if point_id in source]

    def trashed_point(self, clerk_user_id: str, point_id: str) -> KnowledgePoint | None:
        return self.trash.get(point_id)

    def term_holders(self, clerk_user_id: str, term_keys) -> dict[str, TermHolder]:
        holders = {}
        for point in [*self.live.values(), *self.trash.values()]:
            if point.term_key in term_keys:
                holders[point.term_key] = TermHolder(point, point.id in self.trash)
        return holders


def make_point(
    term: str,
    *,
    kind: KnowledgeKind = KnowledgeKind.CONCEPT,
    definition: str = "",
    course_id: str | None = None,
) -> KnowledgePoint:
    now = datetime.now(UTC)
    return KnowledgePoint(
        id=str(uuid4()),
        clerk_user_id=USER,
        term=term,
        term_key=normalize_key(term),
        kind=kind,
        definition=definition,
        mastery=0,
        mastery_source=MasterySource.COMPUTED,
        reset_at=None,
        review_step=0,
        next_review_at=None,
        created_at=now,
        updated_at=now,
        course_id=course_id,
    )


@pytest.fixture
def store(monkeypatch) -> FakeStore:
    fake = FakeStore()
    monkeypatch.setattr(knowledge_backend, "get_knowledge_store", lambda: fake)
    monkeypatch.setattr(knowledge_previews, "_course_names", lambda clerk_user_id: {COURSE: COURSE_NAME})
    monkeypatch.setattr(knowledge_backend, "get_change_store", lambda: FakeChangeStore())
    return fake


@pytest.fixture
def caller() -> OperationCaller:
    return OperationCaller(CurrentUser(clerk_user_id=USER, username="previews", role="user"), ALL_SCOPES)


class FakeChangeStore:
    def __init__(self) -> None:
        self.records: dict[str, PointChange] = {}

    def get(self, clerk_user_id: str, change_id: str) -> PointChange | None:
        return self.records.get(change_id)


def test_update_shows_the_current_block_to_the_proposed_block(store, caller):
    point = store.add("CPU", definition="A processor")

    preview = knowledge_previews.preview_update(
        UpdatePoint(
            point_id=point.id,
            base_version=VERSION,
            term="Central processing unit",
            kind=KnowledgeKind.PROCEDURE,
            definition="The main processor",
        ),
        point.id,
        caller,
    )

    assert preview.notice is None
    assert preview.diff == (
        "--- current\n+++ proposed\n@@ -1,4 +1,4 @@\n"
        "-CPU\n"
        "-kind: concept\n"
        "+Central processing unit\n"
        "+kind: procedure\n"
        " \n"
        "-A processor\n"
        "+The main processor\n"
    )


def test_update_clears_course_and_keeps_unspecified_fields(store, caller):
    point = store.add("CPU", definition="A processor", course_id=COURSE)

    cleared = knowledge_previews.preview_update(
        UpdatePoint(point_id=point.id, base_version=VERSION, course_id=None), point.id, caller
    )
    assert "-course: Operating systems\n" in cleared.diff
    assert "+course:" not in cleared.diff

    renamed = knowledge_previews.preview_update(
        UpdatePoint(point_id=point.id, base_version=VERSION, term="CPU core"), point.id, caller
    )
    assert " course: Operating systems\n" in renamed.diff
    assert "-CPU\n+CPU core\n" in renamed.diff


def test_update_keeps_fields_sent_as_null(store, caller):
    point = store.add("CPU", definition="A processor")

    preview = knowledge_previews.preview_update(
        UpdatePoint(point_id=point.id, base_version=VERSION, term=None, kind=None, definition=None),
        point.id,
        caller,
    )

    assert preview.diff == ""


def test_update_returns_none_for_a_missing_point(store, caller):
    missing = str(uuid4())
    assert knowledge_previews.preview_update(
        UpdatePoint(point_id=missing, base_version=VERSION), missing, caller
    ) is None


def test_create_diffs_empty_text_for_a_free_term(store, caller):
    preview = knowledge_previews.preview_create(
        CreatePoint(term="CPU", definition="A processor"), USER, caller
    )

    assert preview.notice is None
    assert preview.diff == (
        "--- current\n+++ proposed\n@@ -0,0 +1,4 @@\n"
        "+CPU\n"
        "+kind: concept\n"
        "+\n"
        "+A processor\n"
    )


def test_create_shows_the_course_name(store, caller):
    preview = knowledge_previews.preview_create(
        CreatePoint(term="CPU", kind=KnowledgeKind.PROCEDURE, definition="A processor", course_id=COURSE),
        USER,
        caller,
    )

    assert "+course: Operating systems\n" in preview.diff
    assert "+kind: procedure\n" in preview.diff


def test_create_sets_notice_when_the_term_is_held(store, caller):
    store.add("CPU", definition="Old processor")
    active = knowledge_previews.preview_create(
        CreatePoint(term="cpu", definition="New processor"), USER, caller
    )
    assert active.notice == "term_exists"
    assert "-CPU\n+cpu\n" in active.diff
    assert "-Old processor\n+New processor\n" in active.diff

    trashed = store.add("GPU", definition="Old graphics")
    store.trash[trashed.id] = store.live.pop(trashed.id)
    blocked = knowledge_previews.preview_create(
        CreatePoint(term="GPU", definition="New graphics"), USER, caller
    )
    assert blocked.notice == "term_in_trash"
    assert "-Old graphics\n+New graphics\n" in blocked.diff


def test_bulk_update_shows_up_to_twenty_sections_and_counts_the_rest(store, caller):
    points = [store.add(f"Term {index:02d}", definition="Old") for index in range(22)]

    preview = knowledge_previews.preview_bulk_update(
        BulkUpdatePoints(ids=[point.id for point in points], kind=KnowledgeKind.PROCEDURE), USER, caller
    )

    assert preview.diff.count("--- current\n+++ proposed\n") == 20
    assert "-kind: concept\n+kind: procedure\n" in preview.diff
    assert "Term 19" in preview.diff
    assert "Term 20" not in preview.diff
    assert preview.diff.endswith("… +2")


def test_bulk_update_moves_points_to_a_course_and_back(store, caller):
    point = store.add("CPU", definition="A processor")

    added = knowledge_previews.preview_bulk_update(
        BulkUpdatePoints(ids=[point.id], course_id=COURSE), USER, caller
    )
    assert "+course: Operating systems\n" in added.diff

    point = replace(point, course_id=COURSE)
    store.live[point.id] = point
    cleared = knowledge_previews.preview_bulk_update(
        BulkUpdatePoints(ids=[point.id], course_id=None), USER, caller
    )
    assert "-course: Operating systems\n" in cleared.diff
    assert "+course:" not in cleared.diff


def test_delete_and_restore_list_terms(store, caller):
    first = store.add("CPU")
    second = store.add("GPU")
    deleted = knowledge_previews.preview_delete(
        DeletePoints(ids=[first.id, second.id, str(uuid4())]), caller.user, caller
    )
    assert deleted.diff == "- CPU\n- GPU"

    trashed = store.add("TLB")
    store.trash[trashed.id] = store.live.pop(trashed.id)
    restored = knowledge_previews.preview_restore(RestorePoints(ids=[trashed.id]), caller.user, caller)
    assert restored.diff == "+ TLB"


def test_delete_caps_the_list_at_fifty(store, caller):
    points = [store.add(f"Term {index:02d}") for index in range(53)]

    preview = knowledge_previews.preview_delete(
        DeletePoints(ids=[point.id for point in points]), caller.user, caller
    )

    lines = preview.diff.splitlines()
    assert lines[:50] == [f"- Term {index:02d}" for index in range(50)]
    assert lines[50:] == ["… +3"]


def test_merge_deletes_the_source_and_shows_the_target_as_context(store, caller):
    target = store.add("CPU", definition="A processor")
    source = store.add("Processor", definition="A chip")

    preview = knowledge_previews.preview_merge(
        MergePoints(point_id=target.id, source_id=source.id), (target.id, source.id), caller
    )

    assert " A processor\n" in preview.diff
    assert "-Processor\n" in preview.diff
    assert "-kind: concept\n" in preview.diff
    assert "-A chip\n" in preview.diff
    assert "\n+Processor" not in preview.diff


def test_merge_returns_none_when_a_point_is_missing(store, caller):
    target = store.add("CPU")
    missing = str(uuid4())
    assert knowledge_previews.preview_merge(
        MergePoints(point_id=target.id, source_id=missing), (target.id, missing), caller
    ) is None


def test_undo_edit_diffs_after_to_before(store, caller, monkeypatch):
    point = store.add("CPU", definition="New processor")
    record = PointChange(
        id="change-1",
        writer=None,
        created_at=datetime.now(UTC),
        points=(FieldChange(point.id, {"definition": "Old processor"}, {"definition": "New processor"}),),
    )
    fake = FakeChangeStore()
    fake.records["change-1"] = record
    monkeypatch.setattr(knowledge_backend, "get_change_store", lambda: fake)

    preview = knowledge_previews.preview_undo(UndoChange(change_id="change-1"), caller.user, caller)

    assert preview.diff == (
        "--- current\n+++ proposed\n@@ -1,4 +1,4 @@\n"
        " CPU\n"
        " kind: concept\n"
        " \n"
        "-New processor\n"
        "+Old processor\n"
    )


def test_undo_merge_shows_the_record_name(store, caller, monkeypatch):
    fake = FakeChangeStore()
    fake.records["change-2"] = PointChange(
        id="change-2",
        writer=None,
        created_at=datetime.now(UTC),
        points=(),
        kind="merge",
        name="GPU → CPU",
    )
    monkeypatch.setattr(knowledge_backend, "get_change_store", lambda: fake)

    preview = knowledge_previews.preview_undo(UndoChange(change_id="change-2"), caller.user, caller)

    assert preview.diff == "GPU → CPU"


def test_undo_reads_the_change_record_from_the_change_store(store, caller, monkeypatch):
    point = store.add("CPU", definition="New")
    change = PointChange(
        id="change-3",
        writer=None,
        created_at=datetime.now(UTC),
        points=(FieldChange(point.id, {"definition": "Old"}, {"definition": "New"}),),
    )
    fake = FakeChangeStore()
    fake.records["change-3"] = change
    monkeypatch.setattr(knowledge_backend, "get_change_store", lambda: fake)

    preview = knowledge_previews.preview_undo(UndoChange(change_id="change-3"), caller.user, caller)

    assert "-New\n+Old\n" in preview.diff


def test_undo_returns_none_when_the_record_is_missing(store, caller):
    assert knowledge_previews.preview_undo(UndoChange(change_id="missing"), caller.user, caller) is None
