"""HTTP contract of /api/knowledge."""

from __future__ import annotations

import uuid
from concurrent.futures import ThreadPoolExecutor
from threading import Event
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

from app.auth.service import create_access_token
from app.core.config import settings
from app.gateway.errors import UpstreamError, UpstreamTimeoutError
from app.learning.explanations import ExplanationUnavailableError, PointExplanations
from app.learning.grading import grade_closed
from app.learning.knowledge_backend import get_knowledge_service
from app.learning.models import ErrorCause, QuestionType
from app.learning.service import AnswerInput, KnowledgeService
from app.learning.store import KnowledgeStoreError
from app.main import app
from tests.cheatsheet.conftest import set_balance
from tests.learning import test_quiz_routes

explanation_model = test_quiz_routes.model

PREFIX = "/api/knowledge"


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


def create_point(client: TestClient, term: str = "Gradient descent", **extra) -> dict:
    response = client.post(f"{PREFIX}/points", json={"term": term, **extra})
    assert response.status_code == 201, response.text
    return response.json()


def answer(store, user_id: str, point_id: str, **overrides) -> str:
    """Record one graded answer as evidence, as a quiz question does; returns its id."""
    fields = {
        "question_type": QuestionType.CHOICE,
        "stem": "Which method follows the negative gradient?",
        "expected_answer": "B",
        "user_answer": "B",
    }
    fields.update(overrides)
    verdict = grade_closed(fields["question_type"], fields["user_answer"], fields["expected_answer"])
    return KnowledgeService(store).record_answer(user_id, point_id, AnswerInput(**fields, verdict=verdict)).answer.id


def test_endpoints_require_authentication():
    anonymous = TestClient(app)

    assert anonymous.get(f"{PREFIX}/points").status_code == 401
    assert anonymous.post(f"{PREFIX}/points", json={"term": "x"}).status_code == 401
    assert anonymous.post(f"{PREFIX}/match", json={"text": "x"}).status_code == 401


def test_no_route_takes_an_answer_from_the_client(api, store, users):
    client, _ = api
    point = create_point(client)
    body = {"question_type": "choice", "stem": "?", "expected_answer": "A", "user_answer": "A", "correct": True}

    assert client.post(f"{PREFIX}/points/{point['id']}/answers", json=body).status_code in (404, 405)
    assert client.get(f"{PREFIX}/points/{point['id']}").json()["answers"] == []


def test_invalid_point_input_is_rejected(api):
    client, _ = api

    for body in (
        {"term": ""},
        {"term": "   "},
        {"term": "x" * 257},
        {"term": "ok", "kind": "unknown"},
        {"term": "ok", "source_task_id": ""},
        {"term": "ok", "source_task_id": "a\x00b"},
        {"term": "ok", "source_task_id": "x" * 257},
        {"term": "ok", "definition": "d" * 2001},
        {},
    ):
        assert client.post(f"{PREFIX}/points", json=body).status_code == 422, body


def test_other_users_and_unknown_points_answer_404(api):
    client, other = api
    point = create_point(client)
    point_id = point["id"]

    assert client.get(f"{PREFIX}/points/{point_id}").status_code == 200
    for unknown in (str(uuid.uuid4()), "not-a-uuid"):
        assert client.get(f"{PREFIX}/points/{unknown}").status_code == 404

    assert other.get(f"{PREFIX}/points/{point_id}").status_code == 404
    url = f"{PREFIX}/points/{point_id}/explanation"
    assert other.post(url, json={"replaces": None}).status_code == 404
    assert other.post(f"{url}/restore", json={"replaces": "missing"}).status_code == 404
    assert other.delete(f"{PREFIX}/points/{point_id}").status_code == 404
    assert other.post(f"{PREFIX}/points/{point_id}/mastery", json={"action": "mark_mastered"}).status_code == 404
    assert client.get(f"{PREFIX}/points/{point_id}").json()["mastery"] == 0


@both_backends
def test_the_point_detail_reports_mastery_and_evidence(api, store, users):
    client, _ = api
    point = create_point(client)
    answer(store, users[0], point["id"], source_sentence="Gradient descent.", source_start=7, source_end=24)
    answer(store, users[0], point["id"], stem="Missed?", user_answer="A", error_cause=ErrorCause.APPLICATION_ERROR)

    detail = client.get(f"{PREFIX}/points/{point['id']}").json()

    missed, first = sorted(detail["answers"], key=lambda item: item["correct"])
    assert (first["source_start"], first["source_end"], first["counts_toward_mastery"]) == (7, 24, True)
    assert (missed["correct"], missed["error_cause"]) == (False, "application_error")
    assert detail["mastery"] < 50


@pytest.mark.usefixtures("configured_platform_provider")
def test_explanations_are_billed_once_per_version_and_preserve_the_definition(learner, explanation_model):
    client = learner.client()
    learner.put_note("lecture", "# Optimization\nGradient descent follows the negative gradient.")
    point = create_point(client, definition="My definition", source_task_id="lecture")
    assert point["source_task_id"] == "lecture"
    detail = f"{PREFIX}/points/{point['id']}"
    url = f"{detail}/explanation"
    explanation_model.replies.extend(["**First**", "Second"])
    first = client.post(url, json={"replaces": None, "task_id": "lecture", "language": "en"}).json()
    assert first["text"] == "**First**" and not first["stale"] and not first["has_previous"]
    assert "negative gradient" in explanation_model.calls[0]["messages"][1]["content"]
    assert test_quiz_routes.usage(learner) == [("knowledge_explanation", "", "lecture", "success")]
    saved = client.get(detail).json()
    assert saved["explanation"] == first and not saved["explanation_unavailable"]
    assert all(saved[key] == value for key, value in point.items())
    missing = client.post(f"{url}/restore", json={"replaces": first["id"]})
    assert missing.status_code == 404 and missing.json()["detail"] == "No earlier explanation"

    assert client.patch(detail, json={"base_version": point["version"], "definition": "Edited"}).status_code == 200
    assert client.get(detail).json()["explanation"]["stale"]
    second = client.post(url, json={"replaces": first["id"]}).json()
    assert second["text"] == "Second" and second["has_previous"] and not second["stale"]
    assert client.post(url, json={"replaces": first["id"]}).json() == second
    for _ in range(2):
        restored = client.post(f"{url}/restore", json={"replaces": second["id"]}).json()
        assert restored == {**first, "stale": True, "has_previous": True}
    assert len(explanation_model.calls) == 2


@pytest.mark.usefixtures("configured_platform_provider")
def test_explanation_errors_preserve_gateway_status_and_leave_no_entry(learner, explanation_model):
    client = learner.client()
    point = create_point(client)
    url = f"{PREFIX}/points/{point['id']}"
    explanation_model.replies.append("   ")
    assert client.post(f"{url}/explanation", json={"replaces": None}).status_code == 502
    set_balance(learner.clerk_user_id, -1)
    assert client.post(f"{url}/explanation", json={"replaces": None}).status_code == 402
    assert len(explanation_model.calls) == 1
    assert client.get(url).json()["explanation"] is None


@pytest.mark.usefixtures("configured_platform_provider")
@pytest.mark.parametrize(
    ("error", "expected", "outcome"),
    [
        (UpstreamTimeoutError("The model took too long"), (504, "upstream_timeout"), "interrupted"),
        # A proxy's 504 is recorded without usage.
        (UpstreamError("Gateway timeout", upstream_status=504), (502, "upstream_error"), "failed"),
    ],
)
def test_a_waiter_shares_the_explanation_failure_and_a_later_retry_calls_again(
    learner, explanation_model, monkeypatch, error, expected, outcome
):
    client = learner.client()
    point = create_point(client)
    url = f"{PREFIX}/points/{point['id']}/explanation"
    explanation_model.replies.append(error)

    first, second = test_quiz_routes.in_overlap(
        explanation_model,
        monkeypatch,
        lambda: learner.client().post(url, json={"replaces": None}),
        lambda: learner.client().post(url, json={"replaces": None}),
    )

    assert (first.status_code, first.json()["error"]["code"]) == expected
    assert (second.status_code, second.json()["error"]["code"]) == expected
    assert len(explanation_model.calls) == 1
    assert test_quiz_routes.usage(learner) == [("knowledge_explanation", "", None, outcome)]

    explanation_model.during = None
    explanation_model.replies.append("Retried")
    retried = learner.client().post(url, json={"replaces": None})

    assert retried.status_code == 200, retried.text
    assert retried.json()["text"] == "Retried"
    assert len(explanation_model.calls) == 2


@pytest.mark.usefixtures("configured_platform_provider")
def test_explanation_finishes_into_the_trash(learner, explanation_model):
    client = learner.client()
    point = create_point(client)
    url = f"{PREFIX}/points/{point['id']}"
    started, release = Event(), Event()

    def during():
        started.set()
        assert release.wait(30)

    explanation_model.during = during
    explanation_model.replies.append("Saved while trashed")
    with ThreadPoolExecutor(1) as pool:
        pending = pool.submit(client.post, f"{url}/explanation", json={"replaces": None})
        assert started.wait(30)
        assert learner.client().delete(url).status_code == 200
        release.set()
        response = pending.result(30)

    assert response.status_code == 200, response.text
    assert response.json()["text"] == "Saved while trashed"
    restored = learner.client().post(f"/api/html_notes/trash/knowledge_point/{point['id']}/restore")
    assert restored.status_code == 200, restored.text
    assert learner.client().get(url).json()["explanation"]["text"] == "Saved while trashed"


@pytest.mark.usefixtures("configured_platform_provider")
@pytest.mark.parametrize(("reply", "status"), [("Done", 200), ("   ", 502)])
def test_point_detail_reports_an_explanation_being_written(learner, explanation_model, reply, status):
    client = learner.client()
    point = create_point(client)
    url = f"{PREFIX}/points/{point['id']}"
    started, release = Event(), Event()

    def during():
        started.set()
        assert release.wait(30)

    explanation_model.during = during
    explanation_model.replies.append(reply)
    with ThreadPoolExecutor(1) as pool:
        pending = pool.submit(client.post, f"{url}/explanation", json={"replaces": None})
        assert started.wait(30)
        writing = learner.client().get(url).json()
        assert writing["explaining"] is True
        release.set()
        response = pending.result(30)

    assert response.status_code == status
    done = learner.client().get(url).json()
    assert done["explaining"] is False
    if status == 200:
        assert done["explanation"]["text"] == "Done"


def test_unavailable_explanation_keeps_the_point_readable(api, store, users):
    client, _ = api
    point = create_point(client)
    answer(store, users[0], point["id"])
    url = f"{PREFIX}/points/{point['id']}"
    with patch.object(PointExplanations, "read", side_effect=ExplanationUnavailableError("unavailable")):
        detail = client.get(url).json()
        assert detail["explanation_unavailable"] and detail["explanation"] is None
        assert detail["term"] == point["term"] and len(detail["answers"]) == 1
    for method, suffix in [("explain", ""), ("restore", "/restore")]:
        with patch.object(PointExplanations, method, side_effect=ExplanationUnavailableError("unavailable")):
            response = client.post(f"{url}/explanation{suffix}", json={"replaces": "v1"})
            assert response.status_code == 503


def test_mastery_undo_retries_and_rejects_later_changes(api):
    client, other = api
    point = create_point(client)
    url = f"{PREFIX}/points/{point['id']}/mastery"
    marked = client.post(url, json={"action": "mark_mastered"}).json()
    reset = client.post(url, json={"action": "reset"}).json()
    assert marked["undo"]["before"]["review_step"] == point["review_step"] == -1
    assert marked["undo"]["after"]["review_step"] == marked["review_step"]
    assert reset["undo"]["after"]["review_step"] == reset["review_step"] == -1
    assert marked["undo"]["after"] == reset["undo"]["before"]
    assert reset["undo"]["after"]["reset_at"]
    assert other.post(f"{url}/undo", json=reset["undo"]).status_code == 404
    conflict = client.post(f"{url}/undo", json=marked["undo"])
    assert conflict.status_code == 409 and conflict.json()["detail"] == "Mastery changed since then"
    for action, expected in [(reset, marked), (marked, point), (marked, point)]:
        restored = client.post(f"{url}/undo", json=action["undo"])
        assert restored.status_code == 200, restored.text
        for key in ("mastery", "mastery_source", "review_step", "next_review_at"):
            assert restored.json()[key] == expected[key]


def test_mastery_level_follows_marking_resetting_and_undoing(api):
    client, _ = api
    point = create_point(client)
    url = f"{PREFIX}/points/{point['id']}/mastery"
    assert point["mastery_level"] == "low"

    marked = client.post(url, json={"action": "mark_mastered"}).json()
    assert marked["mastery_level"] == "mastered"
    reset = client.post(url, json={"action": "reset"}).json()
    assert reset["mastery_level"] == "low"

    back_to_mastered = client.post(f"{url}/undo", json=reset["undo"])
    assert back_to_mastered.status_code == 200
    assert back_to_mastered.json()["mastery_level"] == "mastered"
    back_to_low = client.post(f"{url}/undo", json=marked["undo"])
    assert back_to_low.status_code == 200
    assert back_to_low.json()["mastery_level"] == "low"


def test_mastery_undo_validates_state(api):
    client, _ = api
    url = f"{PREFIX}/points/{create_point(client)['id']}/mastery"
    undo = client.post(url, json={"action": "mark_mastered"}).json()["undo"]
    for field, value in [
        ("mastery", -1),
        ("mastery", 101),
        ("review_step", -2),
        ("reset_at", "2026-01-01T00:00:00"),
        ("next_review_at", "2026-01-01T00:00:00"),
    ]:
        invalid = {**undo, "before": {**undo["before"], field: value}}
        assert client.post(f"{url}/undo", json=invalid).status_code == 422
    assert client.post(url, json={"action": "explode"}).status_code == 422


def test_delete_point(api):
    client, _ = api
    point = create_point(client)

    assert client.delete(f"{PREFIX}/points/{point['id']}").json() == {
        "success": True,
        "message": "Knowledge point moved to Trash",
        "restorable": True,
        "point_id": point["id"],
    }
    assert client.get(f"{PREFIX}/points/{point['id']}").status_code == 404
    assert client.delete(f"{PREFIX}/points/{point['id']}").status_code == 404


def test_match_finds_the_callers_points_in_note_text(api):
    client, other = api
    descent = create_point(client, "Gradient descent")
    mastered = create_point(client, "Learning rate")
    client.post(f"{PREFIX}/points/{mastered['id']}/mastery", json={"action": "mark_mastered"})
    create_point(other, "Backpropagation")
    text = "Gradient descent tunes the Learning rate; backpropagation is covered elsewhere."

    response = client.post(f"{PREFIX}/match", json={"text": text})

    assert response.status_code == 200
    matches = response.json()["matches"]
    assert [match["point"]["id"] for match in matches] == [descent["id"], mastered["id"]]
    spans = [[text[o["start"] : o["end"]] for o in match["occurrences"]] for match in matches]
    assert spans == [["Gradient descent"], ["Learning rate"]]
    assert [match["point"]["needs_attention"] for match in matches] == [True, False]
    assert response.json()["point_count"] == 2
    assert set(matches[0]["point"]) == {"id", "term", "kind", "mastery", "needs_attention"}
    assert client.post(f"{PREFIX}/match", json={"text": "x" * 500_001}).status_code == 422
    assert client.post(f"{PREFIX}/match", json={}).status_code == 422


def test_service_factory_follows_the_persistence_backend(monkeypatch):
    from app.learning.sqlalchemy_store import SqlAlchemyKnowledgeStore
    from app.persistence.knowledge_points import DataApiKnowledgeStore

    monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "sqlalchemy")
    assert isinstance(get_knowledge_service()._store, SqlAlchemyKnowledgeStore)

    monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", " Data_API ")
    assert isinstance(get_knowledge_service()._store, DataApiKnowledgeStore)


def test_storage_failures_answer_503_with_a_plain_message(api, monkeypatch):
    class Failing:
        def list_match_points(self, *_):
            raise KnowledgeStoreError("Knowledge point listing failed")

    monkeypatch.setattr("app.learning.knowledge_backend.get_knowledge_store", Failing)
    client, _ = api

    response = client.post(f"{PREFIX}/match", json={"text": "x"})

    assert response.status_code == 503
    assert response.json() == {"detail": "Knowledge storage is temporarily unavailable"}


def test_void_answer_route_updates_mastery_and_is_idempotent(api, store, users):
    client, other = api
    point = create_point(client)
    answer_id = answer(store, users[0], point["id"])

    voided = client.post(f"{PREFIX}/points/{point['id']}/answers/{answer_id}/void")
    assert voided.status_code == 200, voided.text
    body = voided.json()
    assert body["voided"] is True
    assert body["point"]["mastery"] == 0

    detail = client.get(f"{PREFIX}/points/{point['id']}").json()
    assert detail["answers"][0]["voided_at"] is not None
    assert detail["answers"][0]["counts_toward_mastery"] is False

    repeated = client.post(f"{PREFIX}/points/{point['id']}/answers/{answer_id}/void")
    assert repeated.status_code == 200
    assert repeated.json()["voided"] is True
    assert other.post(f"{PREFIX}/points/{point['id']}/answers/{answer_id}/void").status_code == 404
    assert client.post(f"{PREFIX}/points/{point['id']}/answers/{uuid.uuid4()}/void").status_code == 404
    assert client.post(f"{PREFIX}/points/{point['id']}/answers/not-a-uuid/void").status_code == 404
