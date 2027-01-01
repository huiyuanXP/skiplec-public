"""HTTP contract of /api/cheatsheets on real storage and database.

POST queues a `cheatsheet_generation` task and answers 202; the worker body runs here through
`run_cheatsheet_generation`, exactly what each runtime executes. The runtime facade
(`dispatch_cheatsheet_generation`) and the provider call are the replaced boundaries.
"""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import text

from app.cheatsheet import tasks
from app.cheatsheet.job import run_cheatsheet_generation
from app.core.db import engine
from app.document_parsing.task_service import TaskStatus, task_manager
from app.gateway.billing import CallAttribution
from app.main import app
from tests.cheatsheet.conftest import set_balance

pytestmark = pytest.mark.usefixtures("configured_platform_provider")

PREFIX = "/api/cheatsheets"
TASK_STATUS = "/api/file_parser/task"
NOTE = "# Memory\n\nThe TLB caches address translations.\n"


@pytest.fixture
def dispatched(monkeypatch) -> list[str]:
    sent: list[str] = []
    monkeypatch.setattr(tasks, "dispatch_cheatsheet_generation", lambda *, task_id: sent.append(task_id))
    return sent


def generate(client: TestClient, scope_type: str, scope_id: str, **extra):
    return client.post(PREFIX, json={"scope": {"type": scope_type, "id": scope_id}, **extra})


def test_endpoints_require_authentication(learner):
    anonymous = TestClient(app)

    assert anonymous.post(PREFIX, json={"scope": {"type": "note", "id": "x"}}).status_code == 401
    assert anonymous.get(PREFIX).status_code == 401
    assert anonymous.get(f"{PREFIX}/20261210T090000-abcdef").status_code == 401


def test_omitted_model_uses_the_saved_cheatsheet_default(learner, provider, dispatched):
    learner.put_note("task-one", NOTE)
    client = learner.client()
    saved = client.put(
        "/api/settings/model-defaults/cheatsheet",
        json={"endpoint_id": "builtin", "model": "claude-opus-5-5"},
    )
    assert saved.status_code == 200, saved.text

    response = generate(client, "note", "task-one")

    assert response.status_code == 202, response.text
    task = task_manager.get_task(response.json()["task_id"])
    assert task is not None
    workflow = dict(task.result["workflow"])
    workflow.pop("sheet_id")
    assert workflow == {
        "scope_type": "note",
        "scope_id": "task-one",
        "model": "claude-opus-5-5",
        "provider": "builtin",
    }
    assert provider.calls == []


def test_missing_model_answers_422_without_creating_a_task(
    learner, dispatched, self_hosted_edition, monkeypatch
):
    from app.auth.dependencies import get_current_user

    monkeypatch.setitem(app.dependency_overrides, get_current_user, lambda: learner.current_user)
    learner.put_note("task-one", NOTE)

    response = generate(learner.client(), "note", "task-one")

    assert response.status_code == 422, response.text
    assert response.json()["detail"]["code"] == "model_not_configured"
    assert dispatched == []
    assert task_manager.get_active_tasks(learner.clerk_user_id) == {}


def test_the_task_runs_to_a_readable_sheet_with_one_model_call(learner, teacher, provider, dispatched):
    learner.put_note("task-one", NOTE)
    teacher.point("TLB")
    client = learner.client()
    queued = generate(client, "note", "task-one")
    assert queued.status_code == 202, queued.text
    task_id = queued.json()["task_id"]
    assert dispatched == [task_id] and provider.calls == []

    run_cheatsheet_generation(dispatched[0])

    status = client.get(f"{TASK_STATUS}/{task_id}").json()
    assert status["status"] == "completed" and status["progress"] == 100
    sheet_id = status["result"]["sheet_id"]
    fetched = client.get(f"{PREFIX}/{sheet_id}")
    assert fetched.status_code == 200
    body = fetched.json()
    assert body["markdown"].startswith("# Memory sheet")
    assert (body["scope_type"], body["scope_id"], body["point_count"], body["personalized"]) == (
        "note",
        "task-one",
        1,
        True,
    )
    assert len(provider.calls) == 1
    assert provider.calls[0]["clerk_user_id"] == learner.clerk_user_id
    assert provider.calls[0]["model"] == "gpt-4o-mini"
    assert provider.calls[0]["attribution"] == CallAttribution(
        "cheatsheet_generation", plugin="cheatsheet", task_id=task_id
    )
    listed = client.get(PREFIX).json()
    assert [item["id"] for item in listed] == [sheet_id]
    assert "markdown" not in listed[0]


def test_a_course_task_reads_the_courses_notes(learner, provider, dispatched):
    learner.put_note("task-one", NOTE)
    course_id = learner.course_with_notes("Operating systems", "task-one")
    client = learner.client()

    response = generate(client, "course", course_id)
    run_cheatsheet_generation(response.json()["task_id"])

    assert response.status_code == 202, response.text
    assert "The TLB caches address translations" in provider.calls[0]["messages"][1]["content"]
    scoped = client.get(PREFIX, params={"scope_type": "course", "scope_id": course_id}).json()
    assert len(scoped) == 1 and scoped[0]["note_count"] == 1


def test_a_second_request_while_the_task_runs_returns_that_task(learner, provider, dispatched):
    learner.put_note("task-one", NOTE)
    client = learner.client()

    first = generate(client, "note", "task-one").json()
    second = generate(client, "note", "task-one").json()
    task_manager.update_task_status(first["task_id"], TaskStatus.PROCESSING, progress=30, current_step="writing")
    third = generate(client, "note", "task-one").json()

    assert first["task_id"] == second["task_id"] == third["task_id"]
    assert [first["existing"], second["existing"], third["existing"]] == [False, True, True]
    assert dispatched == [first["task_id"]]


def test_a_new_request_after_completion_or_failure_queues_a_new_task(learner, provider, dispatched):
    learner.put_note("task-one", NOTE)
    client = learner.client()
    first = generate(client, "note", "task-one").json()
    run_cheatsheet_generation(first["task_id"])
    second = generate(client, "note", "task-one").json()
    provider.response = {"error": "boom"}
    run_cheatsheet_generation(second["task_id"])
    third = generate(client, "note", "task-one").json()

    assert len({first["task_id"], second["task_id"], third["task_id"]}) == 3
    assert [first["existing"], second["existing"], third["existing"]] == [False, False, False]


def test_another_scope_or_model_or_user_gets_its_own_task(learner, other_learner, provider, dispatched):
    learner.put_note("task-one", NOTE)
    learner.put_note("task-two", NOTE)
    other_learner.put_note("task-one", NOTE)
    client = learner.client()
    base = generate(client, "note", "task-one").json()
    other_scope = generate(client, "note", "task-two").json()
    other_model = generate(client, "note", "task-one", model="claude-opus-5-5").json()
    other_user = generate(other_learner.client(), "note", "task-one").json()

    ids = {base["task_id"], other_scope["task_id"], other_model["task_id"], other_user["task_id"]}
    assert len(ids) == 4
    assert len(dispatched) == 4


def test_a_task_whose_worker_went_silent_no_longer_blocks_a_new_request(learner, provider, dispatched):
    learner.put_note("task-one", NOTE)
    client = learner.client()
    stuck = generate(client, "note", "task-one").json()
    task_manager.update_task_status(stuck["task_id"], TaskStatus.PROCESSING, progress=30, current_step="writing")
    with engine.begin() as connection:
        connection.execute(
            text("UPDATE task_jobs SET updated_at = updated_at - interval '2 hours' WHERE id = :id"),
            {"id": stuck["task_id"]},
        )

    fresh = generate(client, "note", "task-one").json()

    assert fresh["task_id"] != stuck["task_id"] and fresh["existing"] is False
    old = task_manager.get_task(stuck["task_id"])
    assert old is not None and old.status is TaskStatus.TIMED_OUT


def test_a_dispatch_failure_answers_500_and_fails_the_task(learner, provider, monkeypatch):
    learner.put_note("task-one", NOTE)

    def unreachable(*, task_id: str) -> None:
        raise RuntimeError("REDIS_URL is not configured")

    monkeypatch.setattr(tasks, "dispatch_cheatsheet_generation", unreachable)
    client = learner.client()

    response = generate(client, "note", "task-one")

    assert response.status_code == 500
    failed = next(iter(task_manager.get_active_tasks(learner.clerk_user_id).values()))
    assert failed.status is TaskStatus.FAILED and "REDIS_URL" in (failed.error_message or "")
    # The failed task does not block a retry once the runtime is back.
    monkeypatch.setattr(tasks, "dispatch_cheatsheet_generation", lambda *, task_id: None)
    assert generate(client, "note", "task-one").status_code == 202


def test_another_users_note_and_course_answer_404(learner, other_learner, provider, dispatched):
    other_learner.put_note("their-task", NOTE)
    foreign_course = other_learner.course_with_notes("Theirs", "their-task")
    client = learner.client()

    assert generate(client, "note", "their-task").status_code == 404
    assert generate(client, "course", foreign_course).status_code == 404
    assert generate(client, "course", "not-a-uuid").status_code == 404
    assert dispatched == [] and provider.calls == []


def test_another_users_task_and_sheet_stay_private(learner, other_learner, provider, dispatched):
    learner.put_note("task-one", NOTE)
    task_id = generate(learner.client(), "note", "task-one").json()["task_id"]
    run_cheatsheet_generation(task_id)
    sheet_id = learner.client().get(f"{TASK_STATUS}/{task_id}").json()["result"]["sheet_id"]
    intruder = other_learner.client()

    assert intruder.get(f"{TASK_STATUS}/{task_id}").status_code == 404
    assert intruder.get(f"{PREFIX}/{sheet_id}").status_code == 404
    assert intruder.get(PREFIX).json() == []


def test_a_traversal_sheet_id_answers_404(learner):
    assert learner.client().get(f"{PREFIX}/..%2F..%2Fetc").status_code == 404


def test_a_blank_note_answers_422_and_queues_nothing(learner, provider, dispatched):
    learner.put_note("task-one", "  \n")

    response = generate(learner.client(), "note", "task-one")

    assert response.status_code == 422
    assert dispatched == [] and provider.calls == []


def test_negative_balance_answers_402_before_a_task_exists(learner, provider, dispatched):
    learner.put_note("task-one", NOTE)
    set_balance(learner.clerk_user_id, -5)
    client = learner.client()

    response = generate(client, "note", "task-one")

    assert response.status_code == 402
    assert response.json()["detail"]["type"] == "insufficient_balance"
    assert dispatched == [] and provider.calls == []
    assert task_manager.get_active_tasks(learner.clerk_user_id) == {}


def test_a_model_outside_the_users_allowance_answers_403(learner, provider, dispatched):
    learner.put_note("task-one", NOTE)

    response = generate(learner.client(), "note", "task-one", model="some-unlisted-model")

    assert response.status_code == 403
    assert dispatched == []


def test_requests_are_validated(learner):
    client = learner.client()

    assert client.post(PREFIX, json={"scope": {"type": "folder", "id": "x"}}).status_code == 422
    assert client.post(PREFIX, json={"scope": {"type": "note", "id": ""}}).status_code == 422
    assert client.post(PREFIX, json={"scope": {"type": "note", "id": "x" * 257}}).status_code == 422
    assert client.post(PREFIX, json={}).status_code == 422
    assert client.get(PREFIX, params={"scope_type": "note"}).status_code == 422


def test_cheatsheet_uses_platform_credentials(learner, dispatched):
    """The hosted edition resolves cheatsheet credentials from the platform row."""
    from unittest.mock import patch

    from tests.cheatsheet.conftest import Provider

    learner.put_note("task-one", NOTE)
    response = generate(learner.client(), "note", "task-one", model="gpt-6-luna", provider="builtin")
    assert response.status_code == 202, response.text
    task = task_manager.get_task(dispatched[0])
    assert task.result["workflow"]["provider"] == "builtin"
    from app.gateway import core as gateway_core

    captured = {}
    real_resolve = gateway_core.resolve_chat_endpoint

    def capture_endpoint(*args, **kwargs):
        endpoint = real_resolve(*args, **kwargs)
        captured["endpoint"] = endpoint
        return endpoint

    with (
        patch("app.gateway.endpoints.validate_provider_base_url"),
        patch.object(gateway_core.PreparedChat, "complete", return_value=Provider().response),
        patch.object(gateway_core, "resolve_chat_endpoint", side_effect=capture_endpoint),
    ):
        run_cheatsheet_generation(dispatched[0])
    endpoint = captured["endpoint"]
    assert (endpoint.provider_id, endpoint.api_key, endpoint.base_url) == (
        "builtin",
        "hosted-test-key",
        "https://platform.example/v1",
    )


def test_cheatsheet_rejects_unmanaged_providers(learner, dispatched, monkeypatch):
    """Only the platform provider serves cheatsheets in the hosted edition, admins included."""
    from app.core.config import settings

    monkeypatch.setattr(settings, "ADMIN_CLERK_USER_IDS", learner.clerk_user_id)
    learner.put_note("task-one", NOTE)
    response = generate(learner.client(), "note", "task-one", model="gpt-6-luna", provider="unmanaged")
    assert response.status_code == 422, response.text
    assert response.json()["detail"]["code"] == "endpoint_missing"
    assert not dispatched

def test_queued_sheet_keeps_dispatch_endpoint(
    learner, dispatched, store_endpoint, self_hosted_edition, monkeypatch
):
    from unittest.mock import patch

    from app.auth.dependencies import get_current_user
    from app.gateway.core import PreparedChat
    from app.llm import endpoint_config_service as endpoints
    from tests.cheatsheet.conftest import Provider

    uid = learner.clerk_user_id
    monkeypatch.setitem(app.dependency_overrides, get_current_user, lambda: learner.current_user)
    learner.put_note("task-one", NOTE)
    model = "gpt-6-luna"
    store_endpoint(uid, "first", is_active=True, model_ids=[model])
    store_endpoint(uid, "second", model_ids=[model])
    client = learner.client()

    def queue(**extra):
        response = generate(client, "note", "task-one", model=model, **extra)
        assert response.status_code == 202, response.text
        task = task_manager.get_task(dispatched[-1])
        assert task.result["workflow"]["provider"] == "first"
        return task.id

    task_id = queue()
    endpoints.set_active_endpoint(uid, "second")
    endpoints.delete_endpoint_config(uid, "first")
    with (
        patch("app.gateway.endpoints.validate_provider_base_url"),
        patch.object(PreparedChat, "complete", autospec=True, return_value=Provider().response) as complete,
    ):
        run_cheatsheet_generation(task_id)
        task = task_manager.get_task(task_id)
        assert task.status == TaskStatus.FAILED
        assert "in the Trash" in task.error_message
        complete.assert_not_called()
        assert client.post("/api/html_notes/trash/endpoint/first/restore").status_code == 200
        task_id = queue(provider="first")
        run_cheatsheet_generation(task_id)
        assert task_manager.get_task(task_id).status == TaskStatus.COMPLETED
        complete.assert_called_once()
        assert complete.call_args.args[0].endpoint.provider_id == "first"
