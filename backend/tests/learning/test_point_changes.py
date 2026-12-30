"""Edit and merge change records on both persistence backends: recording, undo and conflicts."""

from __future__ import annotations

import json
import uuid
from contextlib import contextmanager
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest

from app.core.db import engine
from app.kernel.artifacts import OpContext
from app.learning.mastery import compute_mastery
from app.learning.models import KnowledgeKind, MasterySource
from app.learning.point_changes import (
    ChangeConflictError,
    ChangeNotFoundError,
    FieldChange,
    PointChangeStore,
    UndoableEdit,
    record_edit,
)
from app.learning.relations import plan_merge
from app.learning.store import UNSET
from app.persistence.knowledge_points import DataApiKnowledgeStore
from app.persistence.sql_transaction import SqlTransaction
from tests.learning.test_quiz_store_contract import make_question, make_set
from tests.learning.test_store_contract import make_point

NOW = datetime(2026, 12, 1, 9, 0, tzinfo=UTC)
WRITER = OpContext("user", "user-1")


@pytest.fixture
def id_type(store) -> str:
    return "uuid" if isinstance(store, DataApiKnowledgeStore) else "text"


@pytest.fixture
def tx_factory(store):
    if isinstance(store, DataApiKnowledgeStore):
        return store._database.transaction

    @contextmanager
    def open_transaction():
        with engine.begin() as connection:
            yield SqlTransaction(connection)

    return open_transaction


@pytest.fixture
def changes(store, tx_factory, id_type) -> PointChangeStore:
    return PointChangeStore(tx_factory, id_type)


def _iso(value: datetime) -> str:
    return value.isoformat()


def _insert_relation(
    tx, id_type, *, from_id, to_id, kind="prerequisite", state="accepted", source="manual",
    confidence=None, quote=None, quote_task_id=None,
):
    tx.execute(
        f"""
        INSERT INTO knowledge_relations
            (from_id, to_id, kind, state, source, confidence, quote, quote_task_id, created_at, updated_at)
        VALUES (CAST(:from_id AS {id_type}), CAST(:to_id AS {id_type}), :kind, :state, :source,
                :confidence, :quote, :quote_task_id, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
        """,
        {
            "from_id": from_id, "to_id": to_id, "kind": kind, "state": state, "source": source,
            "confidence": confidence, "quote": quote, "quote_task_id": quote_task_id,
        },
    )


def _insert_trash(tx, id_type, user, *, trash_id, from_id, to_id, kind, name, deleted_at=NOW):
    tx.execute(
        f"""
        INSERT INTO knowledge_relation_trash
            (id, clerk_user_id, from_id, to_id, kind, source, name, deleted_at)
        VALUES (CAST(:trash_id AS text), CAST(:owner AS text), CAST(:from_id AS {id_type}),
                CAST(:to_id AS {id_type}), :kind, 'manual', :name, CAST(:deleted_at AS timestamptz))
        """,
        {
            "trash_id": trash_id, "owner": user, "from_id": from_id, "to_id": to_id,
            "kind": kind, "name": name, "deleted_at": _iso(deleted_at),
        },
    )


def _insert_answer(
    tx, id_type, user, point_id, *, answer_id=None, fingerprint="f" * 64,
    correct=True, voided=False, answered_at=NOW,
):
    answer_id = answer_id or str(uuid.uuid4())
    tx.execute(
        f"""
        INSERT INTO knowledge_answers
            (id, point_id, clerk_user_id, question_type, stem, expected_answer, user_answer, correct,
             grade, error_cause, task_id, source_sentence, source_start, source_end, fingerprint,
             answered_at, voided_at)
        VALUES
            (CAST(:id AS {id_type}), CAST(:point_id AS {id_type}), CAST(:owner AS text), 'choice',
             'Question?', 'A', 'A', CAST(:correct AS boolean), 'good', NULL, 'task-1', 'Sentence.',
             0, 8, CAST(:fingerprint AS text), CAST(:answered_at AS timestamptz),
             CAST(:voided_at AS timestamptz))
        """,
        {
            "id": answer_id, "point_id": point_id, "owner": user, "correct": correct,
            "fingerprint": fingerprint, "answered_at": _iso(answered_at),
            "voided_at": _iso(answered_at) if voided else None,
        },
    )
    return answer_id


def _insert_review(tx, id_type, user, point_id, *, reviewed_at=NOW):
    review_id = uuid.uuid4().hex
    tx.execute(
        f"""
        INSERT INTO knowledge_reviews
            (id, point_id, clerk_user_id, grade, reviewed_at, review_step, next_review_at, was_new)
        VALUES (CAST(:id AS text), CAST(:point_id AS {id_type}), CAST(:owner AS text), 'good',
                CAST(:reviewed_at AS timestamptz), 1, CAST(:next_review_at AS timestamptz), FALSE)
        """,
        {
            "id": review_id, "point_id": point_id, "owner": user,
            "reviewed_at": _iso(reviewed_at), "next_review_at": _iso(reviewed_at + timedelta(days=3)),
        },
    )
    return review_id


def _insert_scan(tx, user, task_id, seen, meanings):
    tx.execute(
        """
        INSERT INTO knowledge_note_scans (clerk_user_id, task_id, seen, meanings)
        VALUES (CAST(:owner AS text), CAST(:task_id AS text), CAST(:seen AS text), CAST(:meanings AS text))
        """,
        {
            "owner": user, "task_id": task_id,
            "seen": json.dumps(seen, ensure_ascii=False),
            "meanings": json.dumps(meanings, ensure_ascii=False),
        },
    )


def _set_point(tx, id_type, user, point_id, **fields):
    assignments = []
    params: dict[str, Any] = {"owner": user, "point_id": point_id}
    for key, value in fields.items():
        params[key] = _iso(value) if isinstance(value, datetime) else value
        if key in ("reset_at", "next_review_at"):
            assignments.append(f"{key} = CAST(:{key} AS timestamptz)")
        elif key == "explanation_key":
            assignments.append(f"explanation_key = CAST(:{key} AS {id_type})")
        elif key in ("mastery", "review_step"):
            assignments.append(f"{key} = CAST(:{key} AS integer)")
        else:
            assignments.append(f"{key} = CAST(:{key} AS text)")
    tx.execute(
        f"UPDATE knowledge_points SET {', '.join(assignments)} "
        f"WHERE id = CAST(:point_id AS {id_type}) AND clerk_user_id = CAST(:owner AS text)",
        params,
    )


def _snapshot(tx_factory, id_type, user) -> dict[str, Any]:
    with tx_factory() as tx:
        points = tx.query(
            "SELECT * FROM knowledge_points WHERE clerk_user_id = CAST(:owner AS text) "
            "ORDER BY CAST(id AS text)",
            {"owner": user},
        )
        relations = tx.query(
            """
            SELECT r.from_id, r.to_id, r.kind, r.state, r.source, r.confidence, r.quote,
                   r.quote_task_id, r.created_at, r.updated_at
            FROM knowledge_relations r
            JOIN knowledge_points f ON f.id = r.from_id
            JOIN knowledge_points t ON t.id = r.to_id
            WHERE f.clerk_user_id = CAST(:owner AS text) AND t.clerk_user_id = CAST(:owner AS text)
            ORDER BY CAST(r.from_id AS text), CAST(r.to_id AS text), r.kind
            """,
            {"owner": user},
        )
        trashed = tx.query(
            "SELECT id, clerk_user_id, from_id, to_id, kind, source, confidence, quote, quote_task_id, "
            "name, deleted_at FROM knowledge_relation_trash WHERE clerk_user_id = CAST(:owner AS text) "
            "ORDER BY CAST(id AS text)",
            {"owner": user},
        )
        answers = tx.query(
            "SELECT * FROM knowledge_answers WHERE clerk_user_id = CAST(:owner AS text) "
            "ORDER BY CAST(id AS text)",
            {"owner": user},
        )
        reviews = tx.query(
            "SELECT * FROM knowledge_reviews WHERE clerk_user_id = CAST(:owner AS text) "
            "ORDER BY CAST(id AS text)",
            {"owner": user},
        )
        questions = tx.query(
            "SELECT * FROM quiz_questions WHERE clerk_user_id = CAST(:owner AS text) "
            "ORDER BY CAST(id AS text)",
            {"owner": user},
        )
        scans = tx.query(
            "SELECT task_id, seen, meanings FROM knowledge_note_scans "
            "WHERE clerk_user_id = CAST(:owner AS text) ORDER BY task_id",
            {"owner": user},
        )
        changes = tx.query(
            "SELECT * FROM knowledge_changes WHERE clerk_user_id = CAST(:owner AS text) ORDER BY id",
            {"owner": user},
        )
    return {
        "points": points,
        "relations": relations,
        "trashed": trashed,
        "answers": answers,
        "reviews": reviews,
        "questions": questions,
        "scans": [
            {"task_id": row["task_id"], "seen": json.loads(row["seen"]), "meanings": json.loads(row["meanings"])}
            for row in scans
        ],
        "changes": changes,
    }


def _without_updated_at(snapshot: dict[str, Any]) -> dict[str, Any]:
    return {
        **snapshot,
        "points": [{key: value for key, value in row.items() if key != "updated_at"} for row in snapshot["points"]],
    }


def _add_quiz_points(quiz_store, user, *point_ids):
    set_id = str(uuid.uuid4())
    questions = tuple(
        make_question(set_id, position=position, point_id=point_id)
        for position, point_id in enumerate(point_ids)
    )
    quiz_store.add_set(user, make_set(id=set_id, questions=questions))
    return [question.id for question in questions]


class _Evidence:
    def __init__(self, answered_at: datetime, correct: bool) -> None:
        self.answered_at = answered_at
        self.correct = correct


# --- Edit records ---------------------------------------------------------------------------


def test_bulk_update_kind_and_course_undo_and_undo_again(store, changes, users):
    user, _ = users
    first, _ = make_point(store, user, term="Alpha", kind=KnowledgeKind.MEMORY, course_id="course-a")
    second, _ = make_point(store, user, term="Beta", kind=KnowledgeKind.CONCEPT, course_id=None)

    bulk = changes.update_points(
        user, [first.id, second.id], kind=KnowledgeKind.PROCEDURE, course_id="course-b", writer=WRITER
    )

    assert bulk.missing == []
    assert bulk.updated == [first.id, second.id]
    assert bulk.change_id is not None
    assert (store.get_point(user, first.id).kind, store.get_point(user, first.id).course_id) == (
        KnowledgeKind.PROCEDURE, "course-b",
    )
    assert (store.get_point(user, second.id).kind, store.get_point(user, second.id).course_id) == (
        KnowledgeKind.PROCEDURE, "course-b",
    )
    edits = changes.undoable_edits(user, first.id)
    assert len(edits) == 1
    edit = edits[0]
    assert isinstance(edit, UndoableEdit)
    assert edit.id == bulk.change_id
    assert edit.writer == WRITER
    assert edit.point_count == 2
    assert edit.fields == FieldChange(
        first.id,
        {"kind": "memory", "course_id": "course-a"},
        {"kind": "procedure", "course_id": "course-b"},
    )
    other_edit = changes.undoable_edits(user, second.id)[0]
    assert other_edit.fields == FieldChange(
        second.id,
        {"kind": "concept", "course_id": None},
        {"kind": "procedure", "course_id": "course-b"},
    )
    assert other_edit.point_count == 2

    undone = changes.undo(user, bulk.change_id, writer=WRITER)

    assert undone.kind == "edit"
    assert undone.restored == [first.id, second.id]
    assert (undone.changed, undone.missing) == ([], [])
    assert undone.change_id is not None
    assert (store.get_point(user, first.id).kind, store.get_point(user, first.id).course_id) == (
        KnowledgeKind.MEMORY, "course-a",
    )
    assert (store.get_point(user, second.id).kind, store.get_point(user, second.id).course_id) == (
        KnowledgeKind.CONCEPT, None,
    )
    assert changes.undoable_edits(user, first.id)[0].id == undone.change_id

    again = changes.undo(user, undone.change_id, writer=WRITER)

    assert again.restored == [first.id, second.id]
    assert (again.changed, again.missing) == ([], [])
    assert (store.get_point(user, first.id).kind, store.get_point(user, first.id).course_id) == (
        KnowledgeKind.PROCEDURE, "course-b",
    )


def test_bulk_update_reports_missing_points(store, changes, users):
    user, other = users
    first, _ = make_point(store, user, term="Alpha")
    trashed, _ = make_point(store, user, term="Beta")
    foreign, _ = make_point(store, other, term="Foreign")
    store.delete_points(user, [trashed.id])
    absent = str(uuid.uuid4())

    bulk = changes.update_points(
        user, [first.id, first.id, absent, trashed.id, foreign.id], kind=KnowledgeKind.DESIGN, course_id=UNSET
    )

    assert bulk.updated == [first.id]
    assert bulk.missing == [absent, trashed.id, foreign.id]
    assert bulk.change_id is not None
    assert store.get_point(user, first.id).kind is KnowledgeKind.DESIGN
    undone = changes.undo(user, bulk.change_id, writer=WRITER)
    assert undone.restored == [first.id]
    assert undone.missing == []
    assert store.get_point(user, first.id).kind is KnowledgeKind.CONCEPT


def _edit_definition(store, user, point_id, definition, *, writer=WRITER):
    current = store.get_point(user, point_id)
    assert current is not None
    edited = store.update_point(
        user,
        point_id,
        base_version=current.version,
        term=None,
        term_key=None,
        kind=None,
        definition=definition,
        course_id=UNSET,
        writer=writer,
    )
    assert edited is not None and edited.change_id is not None
    return edited.change_id


def test_undoable_edits_keep_earlier_definition_and_course_changes(store, changes, users):
    user, _ = users
    point, _ = make_point(store, user, term="Alpha", definition="X")
    definition_change = _edit_definition(store, user, point.id, "Y")
    moved = changes.update_points(user, [point.id], kind=None, course_id="course-b", writer=WRITER)
    assert moved.change_id is not None

    edits = changes.undoable_edits(user, point.id)

    assert [edit.id for edit in edits] == [moved.change_id, definition_change]
    assert [edit.point_count for edit in edits] == [1, 1]
    assert edits[0].fields == FieldChange(point.id, {"course_id": None}, {"course_id": "course-b"})
    assert edits[1].fields == FieldChange(
        point.id,
        {"definition": "X", "definition_source": "user"},
        {"definition": "Y", "definition_source": "user"},
    )

    undone = changes.undo(user, definition_change, writer=WRITER)

    assert (undone.restored, undone.changed, undone.missing) == ([point.id], [], [])
    saved = store.get_point(user, point.id)
    assert (saved.definition, saved.course_id) == ("X", "course-b")


def test_undoable_edits_after_undoing_the_course_move(store, changes, users):
    user, _ = users
    point, _ = make_point(store, user, term="Alpha", definition="X")
    definition_change = _edit_definition(store, user, point.id, "Y")
    moved = changes.update_points(user, [point.id], kind=None, course_id="course-b", writer=WRITER)
    assert moved.change_id is not None

    undone = changes.undo(user, moved.change_id, writer=WRITER)
    assert undone.restored == [point.id]
    assert undone.change_id is not None

    edits = changes.undoable_edits(user, point.id)

    assert [edit.id for edit in edits] == [undone.change_id, definition_change]
    assert edits[0].fields == FieldChange(point.id, {"course_id": "course-b"}, {"course_id": None})
    saved = store.get_point(user, point.id)
    assert (saved.definition, saved.course_id) == ("Y", None)

    again = changes.undo(user, definition_change, writer=WRITER)

    assert again.restored == [point.id]
    saved = store.get_point(user, point.id)
    assert (saved.definition, saved.course_id) == ("X", None)


def test_undoable_edits_drop_a_superseded_definition_and_restore_it_after_undo(store, changes, users):
    user, _ = users
    point, _ = make_point(store, user, term="Alpha", definition="X")
    first = _edit_definition(store, user, point.id, "Y")
    second = _edit_definition(store, user, point.id, "Z")

    assert [edit.id for edit in changes.undoable_edits(user, point.id)] == [second]

    undone = changes.undo(user, second, writer=WRITER)
    assert undone.restored == [point.id]
    assert undone.change_id is not None

    edits = changes.undoable_edits(user, point.id)
    assert [edit.id for edit in edits] == [undone.change_id, first]
    assert store.get_point(user, point.id).definition == "Y"


def test_undoable_edits_match_null_values_and_bulk_point_count(store, changes, users):
    user, _ = users
    first, _ = make_point(store, user, term="Alpha", definition="")
    second, _ = make_point(store, user, term="Beta")
    third, _ = make_point(store, user, term="Gamma")
    filled = _edit_definition(store, user, first.id, "Filled")
    bulk = changes.update_points(
        user, [first.id, second.id, third.id], kind=None, course_id="course-a", writer=WRITER
    )
    assert bulk.change_id is not None

    edits = changes.undoable_edits(user, first.id)

    assert [edit.id for edit in edits] == [bulk.change_id, filled]
    assert edits[0].fields == FieldChange(first.id, {"course_id": None}, {"course_id": "course-a"})
    assert edits[0].point_count == 3
    assert edits[1].fields == FieldChange(
        first.id,
        {"definition": "", "definition_source": "user"},
        {"definition": "Filled", "definition_source": "user"},
    )
    assert [edit.id for edit in changes.undoable_edits(user, second.id)] == [bulk.change_id]

    cleared = changes.update_points(user, [first.id], kind=None, course_id=None, writer=WRITER)
    assert cleared.change_id is not None

    edits = changes.undoable_edits(user, first.id)
    assert [edit.id for edit in edits] == [cleared.change_id, filled]
    assert edits[0].fields == FieldChange(first.id, {"course_id": "course-a"}, {"course_id": None})


def test_undoable_edits_limit_foreign_and_expired(store, changes, tx_factory, users):
    user, other = users
    point, _ = make_point(store, user, term="Alpha", definition="A")
    matching = [
        _edit_definition(store, user, point.id, "B" if index % 2 == 0 else "A")
        for index in range(11)
    ]
    assert store.get_point(user, point.id).definition == "B"

    assert [edit.id for edit in changes.undoable_edits(user, point.id)] == [
        matching[10], matching[8], matching[6], matching[4], matching[2],
    ]

    with tx_factory() as tx:
        record_edit(tx, other, [FieldChange(point.id, {"definition": "A"}, {"definition": "B"})], name="")
    assert [edit.id for edit in changes.undoable_edits(user, point.id)] == [
        matching[10], matching[8], matching[6], matching[4], matching[2],
    ]

    with tx_factory() as tx:
        tx.execute(
            "UPDATE knowledge_changes SET deleted_at = CURRENT_TIMESTAMP - INTERVAL '8 days' "
            "WHERE id = CAST(:id AS text)",
            {"id": matching[10]},
        )
    assert [edit.id for edit in changes.undoable_edits(user, point.id)] == [
        matching[8], matching[6], matching[4], matching[2], matching[0],
    ]


def test_undo_edit_lists_points_trashed_since(store, changes, users):
    user, _ = users
    first, _ = make_point(store, user, term="Alpha")
    second, _ = make_point(store, user, term="Beta")
    bulk = changes.update_points(user, [first.id, second.id], kind=KnowledgeKind.DESIGN, course_id=UNSET)
    store.delete_points(user, [second.id])

    undone = changes.undo(user, bulk.change_id, writer=WRITER)

    assert (undone.restored, undone.changed, undone.missing) == ([first.id], [], [second.id])
    assert undone.change_id is not None
    assert store.get_point(user, first.id).kind is KnowledgeKind.CONCEPT
    assert store.get_point(user, second.id) is None


def test_undo_edit_keeps_points_changed_since(store, changes, users):
    user, _ = users
    first, _ = make_point(store, user, term="Alpha")
    second, _ = make_point(store, user, term="Beta")
    bulk = changes.update_points(user, [first.id, second.id], kind=KnowledgeKind.PROCEDURE, course_id=UNSET)
    current = store.get_point(user, second.id)
    store.update_point(
        user, second.id, base_version=current.version, term=None, term_key=None,
        kind=KnowledgeKind.DESIGN, definition=None, course_id=UNSET, writer=WRITER,
    )

    undone = changes.undo(user, bulk.change_id, writer=WRITER)

    assert (undone.restored, undone.changed, undone.missing) == ([first.id], [second.id], [])
    assert undone.change_id is not None
    assert store.get_point(user, first.id).kind is KnowledgeKind.CONCEPT
    assert store.get_point(user, second.id).kind is KnowledgeKind.DESIGN


def test_undo_edit_refuses_a_taken_term_and_writes_nothing(store, changes, tx_factory, id_type, users):
    user, _ = users
    point, _ = make_point(store, user, term="Alpha")
    edit = store.update_point(
        user, point.id, base_version=point.version, term="Gamma", term_key="gamma",
        kind=None, definition=None, course_id=UNSET, writer=WRITER,
    )
    assert edit is not None and edit.change_id is not None
    make_point(store, user, term="Alpha")
    before = _snapshot(tx_factory, id_type, user)

    with pytest.raises(ChangeConflictError) as error:
        changes.undo(user, edit.change_id, writer=WRITER)

    assert error.value.reason == "term_taken"
    assert _snapshot(tx_factory, id_type, user) == before


def test_undo_rejects_repeated_foreign_and_expired_changes(store, changes, tx_factory, users):
    user, other = users
    own_point, _ = make_point(store, user, term="Alpha")
    foreign_point, _ = make_point(store, other, term="Beta")
    own = changes.update_points(user, [own_point.id], kind=KnowledgeKind.DESIGN, course_id=UNSET)
    foreign = changes.update_points(other, [foreign_point.id], kind=KnowledgeKind.DESIGN, course_id=UNSET)

    undone = changes.undo(user, own.change_id, writer=WRITER)
    assert undone.restored == [own_point.id]

    with pytest.raises(ChangeNotFoundError):
        changes.undo(user, own.change_id, writer=WRITER)
    with pytest.raises(ChangeNotFoundError):
        changes.undo(user, foreign.change_id, writer=WRITER)
    assert store.get_point(user, own_point.id).kind is KnowledgeKind.CONCEPT
    assert store.get_point(other, foreign_point.id).kind is KnowledgeKind.DESIGN

    stale = changes.update_points(user, [own_point.id], kind=KnowledgeKind.MEMORY, course_id=UNSET)
    with tx_factory() as tx:
        tx.execute(
            "UPDATE knowledge_changes SET deleted_at = CURRENT_TIMESTAMP - INTERVAL '8 days' "
            "WHERE id = CAST(:id AS text)",
            {"id": stale.change_id},
        )
    with pytest.raises(ChangeNotFoundError):
        changes.undo(user, stale.change_id, writer=WRITER)


def test_get_returns_a_retained_edit_record(store, changes, tx_factory, users):
    user, other = users
    point, _ = make_point(store, user, term="Alpha")
    edited = store.update_point(
        user, point.id, base_version=point.version, term="Gamma", term_key="gamma",
        kind=None, definition=None, course_id=UNSET, writer=WRITER,
    )
    assert edited is not None and edited.change_id is not None

    record = changes.get(user, edited.change_id)

    assert record is not None
    assert record.id == edited.change_id
    assert record.kind == "edit"
    assert record.name == "Gamma"
    assert record.writer == WRITER
    assert record.points == (
        FieldChange(point.id, {"term": "Alpha", "term_key": "alpha"}, {"term": "Gamma", "term_key": "gamma"}),
    )
    assert record.created_at.tzinfo is not None
    assert changes.get(other, edited.change_id) is None
    assert changes.get(user, str(uuid.uuid4())) is None

    with tx_factory() as tx:
        tx.execute(
            "UPDATE knowledge_changes SET deleted_at = CURRENT_TIMESTAMP - INTERVAL '8 days' "
            "WHERE id = CAST(:id AS text)",
            {"id": edited.change_id},
        )
    assert changes.get(user, edited.change_id) is None


def test_get_returns_a_merge_record_with_its_name(store, changes, tx_factory, id_type, users):
    user, _ = users
    target, _ = make_point(store, user, term="CPU")
    source, _ = make_point(store, user, term="Processor")
    explanation = str(uuid.uuid4())
    with tx_factory() as tx:
        _set_point(tx, id_type, user, source.id, explanation_key=explanation)
    merged = store.merge_points(
        user, target.id, source.id, lambda locked: plan_merge(target.id, source.id, locked), writer=WRITER
    )
    assert merged is not None and merged.change_id is not None

    record = changes.get(user, merged.change_id)

    assert record is not None
    assert record.kind == "merge"
    assert record.name == "Processor → CPU"
    assert record.points == ()
    assert record.writer == WRITER
    assert record.created_at.tzinfo is not None
    assert changes.merge_source(user, merged.change_id) == (source.id, explanation, target.id)


# --- Merge undo -----------------------------------------------------------------------------


def test_merge_undo_restores_both_points_relations_trash_answers_reviews_quiz_and_scans(
    store, changes, quiz_store, tx_factory, id_type, users
):
    user, _ = users
    target, _ = make_point(
        store, user, term="Target", kind=KnowledgeKind.CONCEPT, definition="Target definition",
        course_id="course-a", aliases=("existing",),
    )
    source, _ = make_point(
        store, user, term="Source", kind=KnowledgeKind.MEMORY, definition="Source definition",
        course_id="course-b", aliases=("Source alias",), source_task_id=str(uuid.uuid4()),
    )
    others = [make_point(store, user, term=term)[0] for term in ("A", "B", "C", "D", "E", "P", "Q")]
    a_pt, b_pt, c_pt, d_pt, e_pt, p_pt, q_pt = others
    target_explanation = str(uuid.uuid4())
    source_explanation = str(uuid.uuid4())
    with tx_factory() as tx:
        _set_point(
            tx, id_type, user, target.id, aliases=json.dumps(["existing"]),
            explanation_key=target_explanation, mastery=42, mastery_source="computed",
            reset_at=NOW - timedelta(days=2), review_step=3, next_review_at=NOW + timedelta(days=5),
        )
        _set_point(
            tx, id_type, user, source.id, mastery=64, mastery_source="manual",
            reset_at=None, review_step=1, next_review_at=NOW + timedelta(days=2),
            explanation_key=source_explanation,
        )
        # Every kind of relation the merge planner can move, drop as a duplicate, or drop between the two.
        _insert_relation(tx, id_type, from_id=source.id, to_id=a_pt.id)
        _insert_relation(tx, id_type, from_id=b_pt.id, to_id=source.id, kind="contains")
        _insert_relation(tx, id_type, from_id=source.id, to_id=target.id)
        _insert_relation(tx, id_type, from_id=target.id, to_id=c_pt.id)
        _insert_relation(tx, id_type, from_id=target.id, to_id=d_pt.id)
        _insert_relation(tx, id_type, from_id=source.id, to_id=d_pt.id, state="suggested", source="model",
                         confidence=80, quote="duplicate", quote_task_id="task-1")
        _insert_relation(tx, id_type, from_id=target.id, to_id=e_pt.id, state="suggested", source="model",
                         confidence=70, quote="replaced", quote_task_id="task-1")
        _insert_relation(tx, id_type, from_id=source.id, to_id=e_pt.id)
        _insert_relation(tx, id_type, from_id=p_pt.id, to_id=q_pt.id)
        _insert_trash(tx, id_type, user, trash_id="trash-between", from_id=source.id, to_id=target.id,
                      kind="prerequisite", name="Source → Target", deleted_at=NOW - timedelta(days=1))
        _insert_trash(tx, id_type, user, trash_id="trash-source", from_id=source.id, to_id=p_pt.id,
                      kind="contains", name="Source ⊃ P", deleted_at=NOW - timedelta(days=2))
        _insert_trash(tx, id_type, user, trash_id="trash-target", from_id=target.id, to_id=q_pt.id,
                      kind="prerequisite", name="Target → Q", deleted_at=NOW - timedelta(days=3))
        _insert_answer(tx, id_type, user, source.id, fingerprint="a" * 64, answered_at=NOW - timedelta(days=3))
        _insert_answer(tx, id_type, user, source.id, fingerprint="b" * 64, correct=False,
                       voided=True, answered_at=NOW - timedelta(days=2))
        _insert_answer(tx, id_type, user, target.id, fingerprint="c" * 64, answered_at=NOW - timedelta(days=1))
        _insert_review(tx, id_type, user, source.id, reviewed_at=NOW - timedelta(days=4))
        _insert_review(tx, id_type, user, target.id, reviewed_at=NOW - timedelta(days=5))
        task_one, task_two, task_three = (str(uuid.uuid4()) for _ in range(3))
        _insert_scan(tx, user, task_one,
                     {"d1": {"text": {"a": source.id, "b": target.id}}}, {"a": source.id})
        _insert_scan(tx, user, task_two, {"d2": {"headings": {"c": source.id}}}, {})
        _insert_scan(tx, user, task_three, {"d3": {"text": {"a": target.id}}}, {})
    _add_quiz_points(quiz_store, user, source.id, target.id)

    before = _snapshot(tx_factory, id_type, user)
    merged = store.merge_points(
        user, target.id, source.id, lambda locked: plan_merge(target.id, source.id, locked),
        adopt_explanation=True,
    )
    assert merged is not None and merged.change_id is not None

    undone = changes.undo(user, merged.change_id, writer=WRITER)

    assert undone.kind == "merge"
    assert (undone.change_id, undone.restored, undone.changed, undone.missing) == (
        None, [source.id, target.id], [], [],
    )
    after = _snapshot(tx_factory, id_type, user)
    assert _without_updated_at(after) == _without_updated_at(before)


def test_merge_undo_keeps_a_new_target_answer_and_recomputes_mastery(
    store, changes, tx_factory, id_type, users
):
    user, _ = users
    target, _ = make_point(store, user, term="Target")
    source, _ = make_point(store, user, term="Source")
    base = NOW
    with tx_factory() as tx:
        _set_point(tx, id_type, user, target.id, mastery=10, mastery_source="computed",
                   reset_at=base - timedelta(days=10), review_step=1, next_review_at=base + timedelta(days=1))
        _set_point(tx, id_type, user, source.id, mastery=37, mastery_source="computed",
                   reset_at=base - timedelta(days=20), review_step=0, next_review_at=None)
        _insert_answer(tx, id_type, user, target.id, fingerprint="t1".ljust(64, "0"),
                       correct=True, answered_at=base - timedelta(days=1))
        _insert_answer(tx, id_type, user, target.id, fingerprint="t2".ljust(64, "0"),
                       correct=False, answered_at=base - timedelta(days=1) + timedelta(hours=7))
        _insert_answer(tx, id_type, user, source.id, fingerprint="s1".ljust(64, "0"),
                       correct=False, answered_at=base - timedelta(days=2))
    merged = store.merge_points(user, target.id, source.id,
                                lambda locked: plan_merge(target.id, source.id, locked))
    assert merged is not None and merged.change_id is not None
    new_answer = str(uuid.uuid4())
    with tx_factory() as tx:
        _insert_answer(tx, id_type, user, target.id, answer_id=new_answer,
                       fingerprint="t3".ljust(64, "0"), correct=True, answered_at=base)
        _set_point(tx, id_type, user, target.id, mastery=99, mastery_source="computed",
                   reset_at=None, review_step=5, next_review_at=base + timedelta(days=20))

    changes.undo(user, merged.change_id, writer=WRITER)

    expected = compute_mastery([
        _Evidence(base - timedelta(days=1), True),
        _Evidence(base - timedelta(days=1) + timedelta(hours=7), False),
        _Evidence(base, True),
    ])
    target_after = store.get_point(user, target.id)
    source_after = store.get_point(user, source.id)
    assert target_after.mastery == expected
    assert (target_after.mastery_source, target_after.reset_at, target_after.review_step,
            target_after.next_review_at) == (
        MasterySource.COMPUTED, None, 5, base + timedelta(days=20),
    )
    assert source_after.mastery == 37
    assert source_after.review_step == 0
    with tx_factory() as tx:
        moved = tx.query(
            f"SELECT CAST(id AS text) AS id, CAST(point_id AS text) AS point_id "
            f"FROM knowledge_answers WHERE id = CAST(:id AS {id_type})",
            {"id": new_answer},
        )
    assert moved == [{"id": new_answer, "point_id": target.id}]


def test_merge_undo_recomputes_source_mastery_when_an_answer_was_voided_after_the_merge(
    store, changes, tx_factory, id_type, users
):
    user, _ = users
    target, _ = make_point(store, user, term="Target")
    source, _ = make_point(store, user, term="Source")
    with tx_factory() as tx:
        _set_point(tx, id_type, user, source.id, mastery=80, mastery_source="computed", reset_at=None)
        answer_id = _insert_answer(tx, id_type, user, source.id, fingerprint="s" * 64,
                                   correct=True, answered_at=NOW - timedelta(days=1))
    merged = store.merge_points(user, target.id, source.id,
                                lambda locked: plan_merge(target.id, source.id, locked))
    with tx_factory() as tx:
        tx.execute(
            f"UPDATE knowledge_answers SET voided_at = CAST(:now AS timestamptz) "
            f"WHERE id = CAST(:id AS {id_type})",
            {"now": _iso(NOW), "id": answer_id},
        )

    changes.undo(user, merged.change_id, writer=WRITER)

    assert store.get_point(user, source.id).mastery == 0


def test_merge_undo_refuses_when_target_is_missing(store, changes, tx_factory, id_type, users):
    user, _ = users
    target, _ = make_point(store, user, term="Target")
    source, _ = make_point(store, user, term="Source")
    merged = store.merge_points(user, target.id, source.id,
                                lambda locked: plan_merge(target.id, source.id, locked))
    with tx_factory() as tx:
        tx.execute(
            f"DELETE FROM knowledge_points WHERE id = CAST(:id AS {id_type}) AND clerk_user_id = CAST(:owner AS text)",
            {"id": target.id, "owner": user},
        )
    before = _snapshot(tx_factory, id_type, user)

    with pytest.raises(ChangeConflictError) as error:
        changes.undo(user, merged.change_id, writer=WRITER)

    assert error.value.reason == "target_missing"
    assert _snapshot(tx_factory, id_type, user) == before


def test_merge_undo_refuses_when_source_term_is_taken(store, changes, tx_factory, id_type, users):
    user, _ = users
    target, _ = make_point(store, user, term="Target")
    source, _ = make_point(store, user, term="Source")
    merged = store.merge_points(user, target.id, source.id,
                                lambda locked: plan_merge(target.id, source.id, locked))
    make_point(store, user, term="Source")
    before = _snapshot(tx_factory, id_type, user)

    with pytest.raises(ChangeConflictError) as error:
        changes.undo(user, merged.change_id, writer=WRITER)

    assert error.value.reason == "term_taken"
    assert _snapshot(tx_factory, id_type, user) == before


def test_merge_undo_refuses_after_a_later_merge(store, changes, tx_factory, id_type, users):
    user, _ = users
    target, _ = make_point(store, user, term="Target")
    source, _ = make_point(store, user, term="Source")
    later, _ = make_point(store, user, term="Later")
    merged = store.merge_points(user, target.id, source.id,
                                lambda locked: plan_merge(target.id, source.id, locked))
    store.merge_points(user, target.id, later.id,
                       lambda locked: plan_merge(target.id, later.id, locked))
    before = _snapshot(tx_factory, id_type, user)

    with pytest.raises(ChangeConflictError) as error:
        changes.undo(user, merged.change_id, writer=WRITER)

    assert error.value.reason == "merged_again"
    assert _snapshot(tx_factory, id_type, user) == before


def test_merge_undo_refuses_when_restoring_a_relation_makes_a_cycle(store, changes, tx_factory, id_type, users):
    user, _ = users
    target, _ = make_point(store, user, term="Target")
    source, _ = make_point(store, user, term="Source")
    dropped_holder, _ = make_point(store, user, term="Dropped")
    chain, _ = make_point(store, user, term="Chain")
    with tx_factory() as tx:
        _insert_relation(tx, id_type, from_id=target.id, to_id=dropped_holder.id)
        _insert_relation(tx, id_type, from_id=source.id, to_id=dropped_holder.id)
        _insert_relation(tx, id_type, from_id=chain.id, to_id=source.id)
    merged = store.merge_points(user, target.id, source.id,
                                lambda locked: plan_merge(target.id, source.id, locked))
    with tx_factory() as tx:
        tx.execute(
            f"DELETE FROM knowledge_relations WHERE from_id = CAST(:from_id AS {id_type}) "
            f"AND to_id = CAST(:to_id AS {id_type}) AND kind = 'prerequisite'",
            {"from_id": target.id, "to_id": dropped_holder.id},
        )
        _insert_relation(tx, id_type, from_id=dropped_holder.id, to_id=chain.id)
    before = _snapshot(tx_factory, id_type, user)

    with pytest.raises(ChangeConflictError) as error:
        changes.undo(user, merged.change_id, writer=WRITER)

    assert error.value.reason == "relation_cycle"
    assert _snapshot(tx_factory, id_type, user) == before
