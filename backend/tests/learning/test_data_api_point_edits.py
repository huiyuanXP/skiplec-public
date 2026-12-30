"""Data API point edits: batch trash and restore, course changes, course filters and unvoiding."""

from __future__ import annotations

import json
import uuid
from datetime import UTC, datetime, timedelta

import pytest

from app.learning.models import AnswerRecord, Grade, KnowledgeKind, MasterySource, QuestionType
from app.learning.store import UNSET, PointQuery, PointState
from app.persistence.knowledge_points import DataApiKnowledgeStore

NOW = datetime(2026, 12, 1, 9, 0, tzinfo=UTC)
STATE = PointState(
    mastery=50,
    mastery_source=MasterySource.COMPUTED,
    reset_at=None,
    review_step=0,
    next_review_at=NOW + timedelta(days=3),
)


@pytest.fixture
def store(data_api_database):
    return DataApiKnowledgeStore(data_api_database)


def insert_points(store: DataApiKnowledgeStore, user: str, count: int) -> list[str]:
    with store._database.transaction() as transaction:
        transaction.execute(
            """
            INSERT INTO knowledge_points (id, clerk_user_id, term, term_key, definition)
            SELECT gen_random_uuid(), CAST(:user AS TEXT), 'Term ' || CAST(n AS TEXT), 'term ' || CAST(n AS TEXT),
                   'Definition'
            FROM generate_series(1, CAST(:count AS INTEGER)) AS n
            """,
            {"user": user, "count": count},
        )
        rows = transaction.query(
            "SELECT id FROM knowledge_points WHERE clerk_user_id = CAST(:user AS TEXT) ORDER BY term_key",
            {"user": user},
        )
    return [str(row["id"]) for row in rows]


def test_batch_delete_and_restore_handles_a_thousand_ids(store, users):
    user, other = users
    ids = insert_points(store, user, 1000)
    assert len(ids) == 1000
    missing = str(uuid.uuid4())
    # Reversed order with a repeated id shows both the input order and the de-duplication.
    requested = list(reversed(ids)) + ids[:2]
    unique = list(dict.fromkeys(requested))

    assert store.delete_points(user, requested) == unique
    assert store.delete_points(user, ids) == []
    assert store.get_point(user, ids[0]) is None
    trashed = store.trashed_point(user, ids[0])
    assert trashed is not None and trashed.id == ids[0]
    assert store.trashed_point(user, missing) is None
    assert store.trashed_point(other, ids[0]) is None

    # A point deleted longer than the retention window stays in the trash.
    with store._database.transaction() as transaction:
        transaction.execute(
            "UPDATE knowledge_points SET deleted_at = CURRENT_TIMESTAMP - INTERVAL '8 days' "
            "WHERE id = CAST(:id AS uuid)",
            {"id": ids[500]},
        )
    expected = [point_id for point_id in unique if point_id != ids[500]]
    assert store.restore_points(user, requested + [missing]) == expected
    assert store.get_point(user, ids[0]) is not None
    assert store.get_point(user, ids[500]) is None
    assert store.restore_points(user, ids[:1]) == []


def test_delete_point_reports_whether_it_trashed_a_live_point(store, users):
    user, _ = users
    point, _ = store.create_point(user, term="Gradient descent", term_key="gradient descent", kind=None, definition="")

    assert store.delete_point(user, point.id) is True
    assert store.delete_point(user, point.id) is False
    assert store.trashed_point(user, point.id) is not None


def test_setting_course_to_null_records_both_values(store, users):
    user, _ = users
    course_id = str(uuid.uuid4())
    point, _ = store.create_point(
        user,
        term="Gradient descent",
        term_key="gradient descent",
        kind=KnowledgeKind.MEMORY,
        definition="Slope",
        course_id=course_id,
    )

    edited = store.update_point(
        user,
        point.id,
        base_version=point.version,
        term=None,
        term_key=None,
        kind=None,
        definition=None,
        course_id=None,
    )
    assert edited is not None
    assert edited.point.course_id is None
    assert edited.change_id is not None
    with store._database.transaction() as transaction:
        rows = transaction.query(
            "SELECT kind, name, payload FROM knowledge_changes WHERE id = CAST(:id AS TEXT)",
            {"id": edited.change_id},
        )
    assert rows[0]["kind"] == "edit"
    assert rows[0]["name"] == "Gradient descent"
    assert json.loads(rows[0]["payload"]) == {
        "points": [
            {
                "id": point.id,
                "before": {"course_id": course_id},
                "after": {"course_id": None},
            }
        ]
    }

    repeat = store.update_point(
        user,
        point.id,
        base_version=edited.point.version,
        term=None,
        term_key=None,
        kind=None,
        definition=None,
        course_id=None,
    )
    assert repeat is not None and repeat.change_id is None and repeat.point.course_id is None
    kept = store.update_point(
        user,
        point.id,
        base_version=edited.point.version,
        term="Gradient descent",
        term_key="gradient descent",
        kind=KnowledgeKind.MEMORY,
        definition="Slope",
        course_id=UNSET,
    )
    assert kept is not None and kept.change_id is None and kept.point.course_id is None

    renamed = store.update_point(
        user,
        point.id,
        base_version=kept.point.version,
        term="Gradient descent algorithm",
        term_key="gradient descent algorithm",
        kind=None,
        definition=None,
        course_id=UNSET,
    )
    assert renamed is not None and renamed.change_id is not None
    with store._database.transaction() as transaction:
        rows = transaction.query(
            "SELECT payload FROM knowledge_changes WHERE id = CAST(:id AS TEXT)",
            {"id": renamed.change_id},
        )
    assert json.loads(rows[0]["payload"]) == {
        "points": [
            {
                "id": point.id,
                "before": {"term": "Gradient descent", "term_key": "gradient descent"},
                "after": {"term": "Gradient descent algorithm", "term_key": "gradient descent algorithm"},
            }
        ]
    }


def test_outside_courses_empty_list_keeps_every_point(store, users):
    user, other = users
    course_a = str(uuid.uuid4())
    course_b = str(uuid.uuid4())
    no_course, _ = store.create_point(user, term="Alpha", term_key="alpha", kind=None, definition="")
    in_a, _ = store.create_point(
        user, term="Beta", term_key="beta", kind=None, definition="", course_id=course_a
    )
    in_b, _ = store.create_point(
        user, term="Gamma", term_key="gamma", kind=None, definition="", course_id=course_b
    )
    store.create_point(other, term="Other", term_key="other", kind=None, definition="", course_id=course_a)

    everything = store.search_points(user, PointQuery(outside_courses=()))
    assert everything.total == 3
    assert {row.id for row in everything.points} == {no_course.id, in_a.id, in_b.id}
    assert {row.id: row.course_id for row in everything.points} == {
        no_course.id: None,
        in_a.id: course_a,
        in_b.id: course_b,
    }

    outside = store.search_points(user, PointQuery(outside_courses=(course_a,)))
    assert outside.total == 2
    assert {row.id for row in outside.points} == {no_course.id, in_b.id}

    inside = store.search_points(user, PointQuery(course_id=course_b))
    assert inside.total == 1
    assert [row.id for row in inside.points] == [in_b.id]


def test_void_answer_can_restore_a_voided_answer(store, users):
    user, _ = users
    point, _ = store.create_point(user, term="Alpha", term_key="alpha", kind=None, definition="")
    answer = AnswerRecord(
        id=str(uuid.uuid4()),
        point_id=point.id,
        clerk_user_id=user,
        question_type=QuestionType.OPEN,
        stem="What is the slope?",
        expected_answer="3",
        user_answer="3",
        correct=True,
        grade=Grade.GOOD,
        error_cause=None,
        task_id="task-1",
        source_sentence="The slope is 3.",
        source_start=0,
        source_end=15,
        fingerprint="f" * 64,
        answered_at=NOW,
    )
    store.record_answer(user, point.id, answer.fingerprint, lambda _point, _history: (answer, STATE))
    set_id, question_id = str(uuid.uuid4()), str(uuid.uuid4())
    with store._database.transaction() as transaction:
        transaction.execute(
            """
            INSERT INTO quiz_sets (id, clerk_user_id, task_id, chapter_title, chapter_digest, placed_title,
                                   placed_digest, placed_outline, model)
            VALUES (CAST(:id AS uuid), CAST(:user AS TEXT), 'task-1', 'Chapter', 'digest', 'Chapter', 'digest',
                    '[]', 'model')
            """,
            {"id": set_id, "user": user},
        )
        transaction.execute(
            """
            INSERT INTO quiz_questions (id, set_id, clerk_user_id, task_id, position, stage, question_type, stem,
                                        expected_answer, explanation, source_sentence, source_start, source_end,
                                        point_id, answer_id)
            VALUES (CAST(:id AS uuid), CAST(:set_id AS uuid), CAST(:user AS TEXT), 'task-1', 0, 'completion', 'open',
                    'stem', 'answer', '', 'source', 0, 6, CAST(:point_id AS uuid), CAST(:answer_id AS uuid))
            """,
            {"id": question_id, "set_id": set_id, "user": user, "point_id": point.id, "answer_id": answer.id},
        )

    void_state = PointState(mastery=0, mastery_source=MasterySource.COMPUTED, reset_at=None, review_step=0, next_review_at=None)
    voided_point, changed = store.void_answer(
        user, point.id, answer.id, NOW + timedelta(hours=1), lambda _point, _history: void_state
    )
    assert changed and voided_point is not None and voided_point.mastery == 0
    assert store.get_answer(user, answer.id).voided_at is not None
    with store._database.transaction() as transaction:
        question = transaction.query(
            "SELECT voided_at FROM quiz_questions WHERE id = CAST(:id AS uuid)", {"id": question_id}
        )
    assert question[0]["voided_at"] is not None

    seen_history = []

    def restore_decision(point_before, history):
        seen_history.append(history)
        return STATE

    restored_point, restored = store.void_answer(
        user, point.id, answer.id, NOW + timedelta(hours=2), restore_decision, voided=False
    )
    assert restored and restored_point is not None and restored_point.mastery == 50
    assert len(seen_history[0].summaries) == 1
    assert store.get_answer(user, answer.id).voided_at is None
    with store._database.transaction() as transaction:
        question = transaction.query(
            "SELECT voided_at FROM quiz_questions WHERE id = CAST(:id AS uuid)", {"id": question_id}
        )
    assert question[0]["voided_at"] is None

    again, changed_again = store.void_answer(
        user, point.id, answer.id, NOW + timedelta(hours=3), lambda *_args: pytest.fail("decide must not run"), voided=False
    )
    assert changed_again is False and again is not None and again.mastery == 50
