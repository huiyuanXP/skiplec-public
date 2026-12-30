"""Task call summaries report the user's completed gateway routes."""

import json
from unittest.mock import Mock
from uuid import uuid4

import httpx
import pytest
from sqlmodel import Session

from app.core.config import settings
from app.core.db import engine
from app.core.db_models import UsageEvent
from app.gateway import protocols
from app.gateway.billing import CallAttribution
from app.llm import task_calls
from app.llm.gpt_handler import GPTHandler
from app.persistence.sql_transaction import SqlTransaction
from tests.conftest import UNIFIED_TEST_USER_CLERK_ID

PATH = "/api/config/task-calls"


def _event(
    task_id,
    model,
    endpoint,
    *,
    user=UNIFIED_TEST_USER_CLERK_ID,
    estimated=False,
    status="success",
    input_tokens=None,
    output_tokens=None,
    cache_read_tokens=None,
    cache_write_tokens=None,
):
    return UsageEvent(
        call_id=str(uuid4()),
        clerk_user_id=user,
        purpose="note_generation",
        task_id=task_id,
        model=model,
        endpoint=endpoint,
        estimated=estimated,
        status=status,
        input_tokens=input_tokens,
        output_tokens=output_tokens,
        cache_read_tokens=cache_read_tokens,
        cache_write_tokens=cache_write_tokens,
    )


def test_task_calls_group_only_completed_replies_for_the_current_user(unified_authenticated_client):
    with Session(engine) as session:
        session.add_all(
            [
                _event("b", "writer", "newapi"),
                _event("a", "writer", "newapi", input_tokens=3),
                _event("a", "writer", "newapi", estimated=True, output_tokens=4, cache_read_tokens=2),
                _event("a", "writer", "newapi"),
                _event("a", "writer", "custom"),
                _event("a", "planner", "newapi", input_tokens=0),
                _event("a", "writer", "custom", estimated=True, user="another-user"),
                _event("a", "private", "custom", user="another-user"),
                _event("unrequested", "writer", "newapi"),
                *[
                    _event("a", status, "newapi", status=status)
                    for status in ("failed", "interrupted", "cancelled", "reclaimed")
                ],
            ]
        )
        session.commit()

    response = unified_authenticated_client.get(PATH, params={"task_id": ["b", "a", "a"]})
    assert response.status_code == 200, response.text
    assert response.json() == {
        "calls": [
            {"task_id": "a", "model": "planner", "endpoint": "newapi", "estimated": False, "tokens": 0},
            {"task_id": "a", "model": "writer", "endpoint": "custom", "estimated": False, "tokens": None},
            {"task_id": "a", "model": "writer", "endpoint": "newapi", "estimated": True, "tokens": 9},
            {"task_id": "b", "model": "writer", "endpoint": "newapi", "estimated": False, "tokens": None},
        ]
    }


def test_missing_and_other_users_tasks_return_empty_calls(unified_authenticated_client):
    with Session(engine) as session:
        session.add(_event("private", "writer", "custom", user="another-user"))
        session.commit()

    ids = ["private", *[f"missing-{i}" for i in range(9)]]
    response = unified_authenticated_client.get(PATH, params={"task_id": ids})
    assert response.status_code == 200, response.text
    assert response.json() == {"calls": []}


@pytest.mark.parametrize("count", [0, 11])
def test_task_id_count_is_validated(unified_authenticated_client, count):
    response = unified_authenticated_client.get(PATH, params=[("task_id", str(i)) for i in range(count)])
    assert response.status_code == 422, response.text


@pytest.mark.usefixtures("self_hosted_edition")
def test_task_calls_report_explicit_custom_endpoints(unified_authenticated_client, monkeypatch):
    model = "claude-opus-5-5"
    for endpoint_id, host in (("alpha", "alpha.example"), ("beta", "beta.example")):
        saved = unified_authenticated_client.post(
            "/api/config/endpoints",
            json={
                "endpoint_id": endpoint_id,
                "display_name": endpoint_id.title(),
                "driver": "openai_chat",
                "base_url": f"https://{host}/v1",
                "api_key": f"{endpoint_id}-test-key",
                "model_ids": [model],
            },
        )
        assert saved.status_code == 200, saved.text
    hosts = []

    def upstream(request):
        hosts.append(request.url.host)
        return httpx.Response(
            200,
            json={
                "choices": [{"message": {"role": "assistant", "content": "ok"}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 10, "completion_tokens": 1},
            },
        )

    monkeypatch.setattr(protocols, "new_client", lambda timeout: httpx.Client(transport=httpx.MockTransport(upstream)))
    for provider in ("alpha", "beta"):
        GPTHandler().generate_response(
            clerk_user_id=settings.LOCAL_USER_CLERK_ID,
            provider_id=provider,
            model=model,
            messages=[{"role": "user", "content": "hi"}],
            attribution=CallAttribution("note_generation", task_id="routed"),
        )

    assert hosts == ["alpha.example", "beta.example"]
    response = unified_authenticated_client.get(PATH, params={"task_id": "routed"})
    assert response.status_code == 200, response.text
    assert response.json() == {
        "calls": [
            {"task_id": "routed", "model": model, "endpoint": "alpha", "estimated": False, "tokens": 11},
            {"task_id": "routed", "model": model, "endpoint": "beta", "estimated": False, "tokens": 11},
        ]
    }


@pytest.mark.skipif(engine.dialect.name != "postgresql", reason="The Data API query uses PostgreSQL JSONB")
def test_data_api_binds_user_and_task_ids_and_groups_successful_calls(monkeypatch):
    user = str(uuid4())
    ids = [str(uuid4()), "other-task"]
    with Session(engine) as session:
        session.add_all(
            [
                _event(ids[0], "writer", "builtin", user=user, input_tokens=2),
                _event(ids[0], "writer", "builtin", user=user, estimated=True, output_tokens=3),
                _event(ids[0], "private", "builtin", user="another-user"),
                _event(ids[1], "failed", "builtin", user=user, status="failed"),
                _event("unrequested", "writer", "builtin", user=user),
            ]
        )
        session.commit()

    monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "data_api")
    with engine.connect() as connection:
        database = Mock(wraps=SqlTransaction(connection))
        monkeypatch.setattr(task_calls, "_database", lambda: database)
        calls = task_calls.list_task_calls(user, ids)

    sql, params = database.query.call_args.args
    assert "clerk_user_id = CAST(:clerk_user_id AS text)" in sql
    assert "jsonb_array_elements_text(CAST(:task_ids AS jsonb))" in sql
    assert params == {"clerk_user_id": user, "status": "success", "task_ids": json.dumps(ids)}
    assert [call.model_dump() for call in calls] == [
        {"task_id": ids[0], "model": "writer", "endpoint": "builtin", "estimated": True, "tokens": 5}
    ]
