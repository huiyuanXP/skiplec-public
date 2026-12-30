"""HTTP contract of review sessions, statistics and CSV import."""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta

import pytest
from fastapi.testclient import TestClient
from httpx import Response
from sqlalchemy import text

from app.auth.service import create_access_token
from app.core.config import settings
from app.core.db import engine
from app.learning.card_import import MAX_IMPORT_BYTES, MAX_IMPORT_ROWS
from app.learning.models import MasterySource
from app.learning.store import KnowledgeStore, PointState
from app.main import app
from app.notes.course_store import SqlCourseStore

PREFIX = "/api/knowledge"
START = datetime(2026, 12, 1, 9, 0, tzinfo=UTC)


def both_backends(test):
    test.both_backends = True
    return test


def pytest_generate_tests(metafunc):
    """Route behavior is backend-neutral; only `@both_backends` tests also run the Data API store."""
    if "store" in metafunc.fixturenames:
        backends = ["sqlalchemy", "data_api"] if getattr(metafunc.function, "both_backends", False) else ["sqlalchemy"]
        metafunc.definition.add_marker(pytest.mark.parametrize("store", backends, indirect=True))


def _client(clerk_user_id: str) -> TestClient:
    client = TestClient(app)
    username = clerk_user_id.removeprefix("clerk_")
    client.cookies.set(settings.AUTH_COOKIE_NAME, create_access_token(clerk_user_id=clerk_user_id, username=username))
    return client


@pytest.fixture
def api(store, users, monkeypatch):
    monkeypatch.setattr("app.learning.knowledge_backend.get_knowledge_store", lambda: store)
    return _client(users[0]), _client(users[1])


@pytest.fixture
def course(users):
    created = SqlCourseStore().create_course(users[0], "Operating systems")
    yield created.id
    with engine.begin() as connection:
        connection.execute(
            text("DELETE FROM courses WHERE clerk_user_id IN (:a, :b)"),
            {"a": users[0], "b": users[1]},
        )


def seed_due(store, user: str, term: str, *, course_id: str | None = None, due_at: datetime | None = None) -> str:
    point, _ = store.create_point(
        user, term=term, term_key=term.casefold(), kind=None, definition=f"Definition of {term}", course_id=course_id
    )
    store.change_state(
        user,
        point.id,
        lambda _: PointState(
            mastery=0,
            mastery_source=MasterySource.COMPUTED,
            reset_at=None,
            review_step=0,
            next_review_at=due_at or START - timedelta(days=1),
        ),
    )
    return point.id


def grade(client: TestClient, review_id: str, point_id: str, card_version: str, value: str = "good") -> Response:
    return client.post(
        f"{PREFIX}/reviews/{review_id}/grade",
        json={"point_id": point_id, "grade": value, "card_version": card_version, "tz": "UTC"},
    )


def test_review_and_import_endpoints_require_authentication():
    anonymous = TestClient(app)

    assert anonymous.get(f"{PREFIX}/reviews/due").status_code == 401
    assert anonymous.get(f"{PREFIX}/reviews/stats").status_code == 401
    assert anonymous.post(f"{PREFIX}/reviews/r1/grade", json={"point_id": "x", "grade": "good"}).status_code == 401
    assert anonymous.post(f"{PREFIX}/import", data={"course_id": "x"}).status_code == 401


def test_due_cards_can_be_filtered_by_an_owned_course(api, store, users, course):
    client, other = api
    in_course = seed_due(store, users[0], "Paging", course_id=course)
    seed_due(store, users[0], "Softmax")
    seed_due(store, users[1], "Foreign")

    everything = client.get(f"{PREFIX}/reviews/due").json()
    filtered = client.get(f"{PREFIX}/reviews/due", params={"course_id": course}).json()

    assert {item["point"]["term"] for item in everything["items"]} == {"Paging", "Softmax"}
    assert [item["point"]["id"] for item in filtered["items"]] == [in_course]
    assert filtered["course_id"] == course
    assert all(item["review_id"] for item in filtered["items"])
    assert other.get(f"{PREFIX}/reviews/due", params={"course_id": course}).status_code == 404
    assert client.get(f"{PREFIX}/reviews/due", params={"course_id": "not-a-uuid"}).status_code == 404
    assert client.get(f"{PREFIX}/reviews/due", params={"limit": 0}).status_code == 422
    assert client.get(f"{PREFIX}/reviews/due", params={"limit": 101}).status_code == 422
    for tz in ("posixrules", "localtime", "Factory"):
        assert client.get(f"{PREFIX}/reviews/due", params={"tz": tz}).status_code == 422


@both_backends
def test_grading_a_presented_card_is_idempotent_and_rejects_conflicts(api, store, users):
    client, other = api
    point_id = seed_due(store, users[0], "Gradient descent")
    other_point = seed_due(store, users[1], "Foreign")
    [card] = client.get(f"{PREFIX}/reviews/due").json()["items"]
    review_id = card["review_id"]

    version = card["card_version"]
    first = grade(client, review_id, point_id, version, "easy")
    repeated = grade(client, review_id, point_id, version, "easy")
    conflict = grade(client, review_id, point_id, version, "again")
    foreign = grade(other, review_id, other_point, version, "easy")

    assert first.status_code == 200, first.text
    body = first.json()
    assert body["created"] is True
    assert body["review_id"] == review_id
    assert body["review"]["grade"] == "easy"
    assert body["review"]["point_id"] == point_id
    assert body["point"]["review_step"] == body["review"]["review_step"]
    assert body["point"]["next_review_at"] == body["review"]["next_review_at"]
    assert repeated.status_code == 200
    assert repeated.json()["created"] is False
    assert repeated.json()["review"] == body["review"]
    assert conflict.status_code == 409
    assert foreign.status_code == 404
    assert grade(client, review_id, str(uuid.uuid4()), version).status_code == 404
    assert grade(client, review_id, "not-a-uuid", version).status_code == 404
    assert grade(client, "another-review", point_id, version, "perfect").status_code == 422


def test_grade_requires_card_version_and_a_valid_timezone(
    api: tuple[TestClient, TestClient], store: KnowledgeStore, users: tuple[str, str]
) -> None:
    client, _ = api
    point_id = seed_due(store, users[0], "Gradient descent")
    url = f"{PREFIX}/reviews/r1/grade"
    body = {"point_id": point_id, "grade": "good"}

    assert client.post(url, json={**body, "tz": "UTC"}).status_code == 422
    body["card_version"] = "version"
    assert client.post(url, json=body).status_code == 422
    for tz in ("", "Mars/Olympus", "x" * 65, "posixrules", "localtime", "Factory"):
        assert client.post(url, json={**body, "tz": tz}).status_code == 422
    assert client.get(f"{PREFIX}/reviews/stats").json()["total_reviews"] == 0


def test_grade_reports_changed_cards_before_daily_limit(
    api: tuple[TestClient, TestClient], store: KnowledgeStore, users: tuple[str, str],
    course: str, monkeypatch: pytest.MonkeyPatch,
) -> None:
    client, _ = api
    monkeypatch.setattr("app.learning.service.NEW_CARDS_PER_DAY", 1)
    store.create_point(users[0], term="First", term_key="first", kind=None, definition="Definition")
    [first] = client.get(f"{PREFIX}/reviews/due").json()["items"]
    [stale] = client.get(f"{PREFIX}/reviews/due").json()["items"]
    store.create_point(users[0], term="Second", term_key="second", kind=None, definition="Definition", course_id=course)
    [extra] = client.get(f"{PREFIX}/reviews/due", params={"course_id": course}).json()["items"]
    assert first["review_id"] != stale["review_id"]
    assert first["is_new"] is True
    assert first["card_version"] == stale["card_version"]
    assert grade(client, first["review_id"], first["point"]["id"], first["card_version"]).status_code == 200
    changed = grade(client, stale["review_id"], stale["point"]["id"], stale["card_version"])
    assert changed.status_code == 409
    assert changed.json()["detail"]["code"] == "card_changed"
    assert changed.json()["detail"]["message"]
    limited = grade(client, extra["review_id"], extra["point"]["id"], extra["card_version"])
    assert limited.status_code == 409
    assert limited.json()["detail"]["code"] == "daily_limit_reached"
    assert limited.json()["detail"]["message"]
    assert client.get(f"{PREFIX}/reviews/stats").json()["total_reviews"] == 1


def test_review_stats_report_the_recent_window_and_timezone(api, store, users):
    client, _ = api
    point_id = seed_due(store, users[0], "Gradient descent")
    [card] = client.get(f"{PREFIX}/reviews/due").json()["items"]
    assert grade(client, "review-1", point_id, card["card_version"]).status_code == 200

    body = client.get(f"{PREFIX}/reviews/stats", params={"tz": "Asia/Shanghai"}).json()

    assert body["timezone"] == "Asia/Shanghai"
    assert len(body["days"]) == 365
    assert body["total_reviews"] == 1
    assert sum(day["count"] for day in body["days"]) == 1
    assert body["current_streak"] == 1 and body["longest_streak"] == 1
    assert body["days"][-1]["date"] == body["today"]
    for tz in ("Mars/Olympus", "x" * 65, "posixrules", "localtime", "Factory"):
        assert client.get(f"{PREFIX}/reviews/stats", params={"tz": tz}).status_code == 422


def test_import_previews_and_then_commits_good_rows_into_the_course(api, store, users, course):
    client, other = api
    content = (
        b"Gradient descent,Steepest descent,ml math\n"
        b"gradient descent,Steepest descent,ml math\n"
        b"Softmax,,\n"
        b"Backprop,Chain rule,\n"
    )

    preview = client.post(
        f"{PREFIX}/import",
        files={"file": ("cards.csv", content, "text/csv")},
        data={"course_id": course},
    )

    assert preview.status_code == 200, preview.text
    plan = preview.json()["plan"]
    assert preview.json()["imported"] == 0
    assert (plan["total_rows"], plan["new_rows"], plan["duplicate_rows"], plan["error_rows"]) == (4, 2, 1, 1)
    assert [row["status"] for row in plan["rows"]] == ["new", "duplicate", "new"]
    assert plan["errors"] == [{"line": 3, "message": "Back is blank"}]
    assert store.list_points(users[0]) == []

    committed = client.post(
        f"{PREFIX}/import",
        files={"file": ("cards.csv", content, "text/csv")},
        data={"course_id": course, "commit": "true", "import_id": "attempt-1", "plan_version": plan["plan_version"]},
    )
    repeated = client.post(
        f"{PREFIX}/import",
        files={"file": ("cards.csv", content, "text/csv")},
        data={"course_id": course},
    )
    assert committed.status_code == 200, committed.text
    assert (committed.json()["created"], committed.json()["updated"], committed.json()["imported"]) == (2, 0, 2)
    points = {point.term: point for point in store.list_points(users[0])}
    assert set(points) == {"Gradient descent", "Backprop"}
    assert (points["Gradient descent"].course_id, points["Gradient descent"].tags) == (course, "ml math")
    assert repeated.json()["plan"]["duplicate_rows"] == 3
    assert other.post(
        f"{PREFIX}/import",
        files={"file": ("cards.csv", b"G1,D1\n", "text/csv")},
        data={"course_id": course},
    ).status_code == 404


def test_import_rejects_bad_course_oversized_and_malformed_files(api, store, users, course):
    client, _ = api

    assert client.post(
        f"{PREFIX}/import",
        files={"file": ("cards.csv", b"G1,D1\n", "text/csv")},
        data={"course_id": "not-a-uuid"},
    ).status_code == 404
    assert client.post(
        f"{PREFIX}/import",
        files={"file": ("cards.csv", b"G1,D1\n", "text/csv")},
        data={"course_id": str(uuid.uuid4())},
    ).status_code == 404
    assert client.post(
        f"{PREFIX}/import",
        files={"file": ("cards.csv", b"a" * (MAX_IMPORT_BYTES + 1), "text/csv")},
        data={"course_id": course},
    ).status_code == 413
    assert client.post(
        f"{PREFIX}/import",
        files={"file": ("cards.csv", b"G1,\xff\xfe", "text/csv")},
        data={"course_id": course},
    ).status_code == 422
    too_many = "".join(f"Term {index},Definition {index}\n" for index in range(MAX_IMPORT_ROWS + 1)).encode()
    assert client.post(
        f"{PREFIX}/import",
        files={"file": ("cards.csv", too_many, "text/csv")},
        data={"course_id": course},
    ).status_code == 422
    assert store.list_points(users[0]) == []
