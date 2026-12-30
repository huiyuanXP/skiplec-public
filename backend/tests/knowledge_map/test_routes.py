"""HTTP contract of /api/knowledge-map on real storage, database and knowledge points."""

from __future__ import annotations

import uuid

from fastapi.testclient import TestClient

from app.learning.relation_routes import get_relation_service
from app.main import app
from app.notes import search_backfill, search_index, trash
from app.notes.course_store import SqlCourseStore

PREFIX = "/api/knowledge-map"
LECTURE_1 = "# Lecture 1\n\n## Vectors\n\nA vector has magnitude.\n\n## Matrices\n\nA matrix maps vectors.\n"
LECTURE_2 = "# Lecture 2\n\n## Eigenvalues\n\nAn eigenvalue of a matrix scales an eigenvector.\n"


def test_endpoints_require_authentication(learner):
    anonymous = TestClient(app)

    assert anonymous.get(f"{PREFIX}/notes/x").status_code == 401
    assert anonymous.get(f"{PREFIX}/points/{uuid.uuid4()}/notes").status_code == 401
    assert anonymous.get(f"{PREFIX}/courses/{uuid.uuid4()}").status_code == 401
    assert anonymous.get(f"{PREFIX}/global").status_code == 401


def test_point_notes_searches_both_widths_and_keeps_the_source_until_trashed(learner, teacher, monkeypatch):
    learner.put_note("origin", "# Original\n\nEdited.")
    learner.put_note("other", "# Other\n\n## Part One\n\nDot   product and DOT PRODUCT.")
    learner.put_note("wide", "# Wide\n\nＤＯＴ　ＰＲＯＤＵＣＴ.")
    # Writes populate the projection. Start with historical notes awaiting their first backfill.
    search_index.delete_user(learner.username)
    point = teacher.point("Ｄｏｔ   Ｐｒｏｄｕｃｔ", source_task_id="origin")
    client = learner.client()
    url = f"{PREFIX}/points/{point}/notes"

    with monkeypatch.context() as patch:
        patch.setattr(search_backfill, "NOTES_PER_REQUEST", 0)
        response = client.get(url)
    assert response.status_code == 200, response.text
    origin = {"task_id": "origin", "title": "Original", "is_source": True, "count": 0, "sections": []}
    assert response.json() == {"notes": [origin], "truncated": False, "index_building": True}

    body = client.get(url).json()
    assert not body["index_building"]
    assert body["notes"][0] == origin
    hits = {note["task_id"]: note for note in body["notes"][1:]}
    assert hits["other"] == {
        "task_id": "other",
        "title": "Other",
        "is_source": False,
        "count": 2,
        "sections": [{"section_id": "part-one", "title": "Part One", "count": 2}],
    }
    assert hits["wide"]["sections"] == [{"section_id": None, "title": "", "count": 1}]
    assert trash.trash_note(learner.username, learner.clerk_user_id, "origin")
    assert {n["task_id"] for n in client.get(url).json()["notes"]} == {"other", "wide"}


def test_point_notes_count_visible_terms_by_section(learner, teacher):
    term, bold, italic = "虚拟内存", "虚拟**内存**", "虚拟*内存*"
    learner.put_note("origin", f"# Original\n\n## Basics\n\n{bold}\n\n## Recap\n\n{bold}")
    learner.put_note("other", f"# Other\n\n## Review\n\n{italic}")
    point = teacher.point(term, source_task_id="origin")

    response = learner.client().get(f"{PREFIX}/points/{point}/notes")

    assert response.status_code == 200, response.text
    notes = response.json()["notes"]
    assert [(n["task_id"], n["is_source"], n["count"]) for n in notes] == [
        ("origin", True, 2),
        ("other", False, 1),
    ]
    assert notes[0]["sections"] == [
        {"section_id": "basics", "title": "Basics", "count": 1},
        {"section_id": "recap", "title": "Recap", "count": 1},
    ]
    assert notes[1]["sections"] == [{"section_id": "review", "title": "Review", "count": 1}]


def test_point_notes_also_search_the_original_spelling(learner, teacher):
    term = "C＋＋"
    learner.put_note("lesson-1", f"# Lesson\n\n{term}.")
    point = teacher.point(term)

    body = learner.client().get(f"{PREFIX}/points/{point}/notes").json()

    assert [(n["task_id"], n["count"]) for n in body["notes"]] == [("lesson-1", 1)]


def test_point_notes_hides_foreign_missing_and_invalid_points(learner, other_learner, teacher):
    point = teacher.point("vector")
    client = other_learner.client()
    for point_id in (point, uuid.uuid4(), "not-a-uuid"):
        assert client.get(f"{PREFIX}/points/{point_id}/notes").status_code == 404


def test_note_map_reports_sections_points_and_earlier_lessons(learner, teacher, knowledge):
    vector, matrix = teacher.point("vector"), teacher.point("matrix")
    eigenvalue = teacher.point("eigenvalue")
    relations = get_relation_service()
    relations.replace_prerequisites(learner.clerk_user_id, eigenvalue, [matrix], base_ids=[])
    relations.replace_prerequisites(learner.clerk_user_id, matrix, [vector], base_ids=[])
    learner.put_note("lesson-1", LECTURE_1)
    learner.put_note("lesson-2", LECTURE_2)
    course_id = learner.course_with_notes("Linear algebra", "lesson-1", "lesson-2")

    response = learner.client().get(f"{PREFIX}/notes/lesson-2")

    assert response.status_code == 200, response.text
    body = response.json()
    assert (body["task_id"], body["title"], body["course_id"]) == ("lesson-2", "Lecture 2", course_id)
    assert [section["id"] for section in body["sections"]] == ["eigenvalues"]
    points = {point["id"]: point for point in body["points"]}
    assert points[eigenvalue]["status"] == "new"
    assert points[eigenvalue]["occurrences"] == [{"task_id": "lesson-2", "section_id": "eigenvalues", "count": 1}]
    assert points[matrix]["status"] == "reviewed" and points[matrix]["learned_in"]["task_id"] == "lesson-1"
    assert points[matrix]["learned_in"]["section_id"] == "matrices"
    assert points[vector]["in_note"] is False and points[vector]["learned_in"]["task_id"] == "lesson-1"
    assert sorted(body["edges"], key=lambda edge: edge["to_id"] != eigenvalue) == [
        {"from_id": matrix, "to_id": eigenvalue, "kind": "prerequisite", "source": "manual", "confidence": None},
        {"from_id": vector, "to_id": matrix, "kind": "prerequisite", "source": "manual", "confidence": None},
    ]


def test_note_map_can_be_retried_after_a_storage_timeout(learner, unreadable):
    learner.put_note("lesson-1", LECTURE_1)
    client = learner.client()
    url = f"{PREFIX}/notes/lesson-1"

    with unreadable("GetObject", "/lesson-1/"):
        assert client.get(url).status_code == 503

    assert client.get(url).status_code == 200


def test_course_map_fails_when_one_note_is_unreadable(learner, unreadable):
    learner.put_note("lesson-1", LECTURE_1)
    learner.put_note("lesson-2", LECTURE_2)
    course_id = learner.course_with_notes("Linear algebra", "lesson-1", "lesson-2")

    with unreadable("GetObject", "/lesson-2/"):
        assert learner.client().get(f"{PREFIX}/courses/{course_id}").status_code == 503


def test_global_map_requires_the_note_list(learner, unreadable):
    with unreadable("ListObjectsV2", "/tasks/"):
        response = learner.client().get(f"{PREFIX}/global")

    assert response.status_code == 503
    assert response.json()["detail"] == "Could not list your notes; try again later"


def test_note_map_of_a_note_the_user_does_not_own_is_404(learner, other_learner, teacher):
    teacher.point("matrix")
    other_learner.put_note("their-note", "# Theirs\n\nA matrix.\n")

    assert learner.client().get(f"{PREFIX}/notes/their-note").status_code == 404
    assert learner.client().get(f"{PREFIX}/notes/missing").status_code == 404
    assert learner.client().get(f"{PREFIX}/notes/..%2Fescape").status_code == 404


def test_course_map_aggregates_the_notes_and_hides_other_users_courses(learner, other_learner, teacher):
    matrix = teacher.point("matrix")
    learner.put_note("lesson-1", LECTURE_1)
    learner.put_note("lesson-2", LECTURE_2)
    course_id = learner.course_with_notes("Linear algebra", "lesson-1", "lesson-2")

    response = learner.client().get(f"{PREFIX}/courses/{course_id}")
    foreign = other_learner.client().get(f"{PREFIX}/courses/{course_id}")

    assert response.status_code == 200, response.text
    body = response.json()
    assert (body["course_id"], body["name"]) == (course_id, "Linear algebra")
    assert {note["task_id"] for note in body["notes"]} == {"lesson-1", "lesson-2"}
    point = next(point for point in body["points"] if point["id"] == matrix)
    assert {occurrence["task_id"] for occurrence in point["occurrences"]} == {"lesson-1", "lesson-2"}
    assert foreign.status_code == 404
    assert learner.client().get(f"{PREFIX}/courses/not-a-uuid").status_code == 404
    assert learner.client().get(f"{PREFIX}/courses/{uuid.uuid4()}").status_code == 404


def test_global_map_has_courses_and_prerequisite_edges_for_the_caller_only(learner, other_learner):
    store = SqlCourseStore()
    calculus = store.create_course(learner.clerk_user_id, "Calculus")
    algebra = store.create_course(learner.clerk_user_id, "Linear algebra")
    store.replace_prerequisites(learner.clerk_user_id, algebra.id, [calculus.id], lambda known, existing: None)
    store.create_course(other_learner.clerk_user_id, "Theirs")

    body = learner.client().get(f"{PREFIX}/global").json()

    assert {course["name"] for course in body["courses"]} == {"Calculus", "Linear algebra"}
    assert body["edges"] == [{"from_id": calculus.id, "to_id": algebra.id}]
