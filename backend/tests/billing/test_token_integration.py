"""Billing gates refuse negative balances and allow zero."""

from unittest.mock import patch
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from sqlmodel import Session, col, delete, select

from app.agent_sessions import runtime, store
from app.auth.service import create_access_token
from app.chat.turns import ChatTurnKind
from app.core.db import engine
from app.core.db_models import AuthUser, ChatConversation, PlatformProviderConfig
from app.main import app
from tests.conftest import create_user, delete_user

client = TestClient(app)


@pytest.fixture(autouse=True)
def platform_models(configured_platform_provider):
    """Hosted billing verification runs against a configured platform provider whose
    model list carries the models these requests use."""
    with Session(engine) as session:
        row = session.get(PlatformProviderConfig, 1)
        row.model_ids = sorted(set(row.model_ids) | {"gpt-6-luna", "gpt-5.1"})
        session.add(row)
        session.commit()


def _account(balance: float):
    username = f"balance_gate_{uuid4().hex[:12]}"
    create_user(username, "testpassword123")
    with Session(engine) as session:
        user = session.exec(select(AuthUser).where(AuthUser.username == username)).first()
        user.token_balance = balance
        session.add(user)
        session.commit()
    token = create_access_token(clerk_user_id=f"clerk_{username}", username=username)
    return username, {"Authorization": f"Bearer {token}"}


def _delete_account(username):
    with Session(engine) as session:
        session.execute(delete(ChatConversation).where(col(ChatConversation.clerk_user_id) == f"clerk_{username}"))
        session.commit()
    delete_user(username)


@pytest.fixture
def negative_account():
    username, headers = _account(-5)
    yield headers
    _delete_account(username)


@pytest.fixture
def empty_account():
    username, headers = _account(0)
    yield headers
    _delete_account(username)


@pytest.mark.parametrize("path", ["generate-note-stream", "generate-note", "generate-html-note"])
def test_note_generation_refuses_a_negative_balance(negative_account, path):
    response = client.post(
        f"/api/file_parser/{path}",
        data={
            "task_folder": "non-existent-folder",
            "model": "gpt-6-luna",
            "language": "中文",
            "max_tokens": 128000,
            "max_completion_tokens": 128000,
            "provider": "builtin",
        },
        headers=negative_account,
    )

    assert response.status_code == 402
    assert response.json()["detail"]["type"] == "insufficient_balance"
    assert response.json()["detail"]["code"] == "NEGATIVE_BALANCE"


def _submit(headers):
    turn_id = uuid4().hex
    with patch.object(runtime, "dispatch_turn"):
        response = client.post(
            f"/api/conversations/{uuid4()}/turns",
            json={
                "turn_id": turn_id,
                "create": {},
                "user_message": {"id": uuid4().hex, "content": "Hello"},
                "model": "gpt-5.1",
                "provider": "builtin",
            },
            headers=headers,
        )
    assert response.status_code == 201, response.text
    return store.get(turn_id)


def test_chat_refuses_a_negative_balance_before_calling_a_model(negative_account):
    turn = _submit(negative_account)
    with (
        patch("app.chat.routes.gpt_handler.get_endpoint_config") as config,
        patch.object(runtime.node_process, "prewarm"),
    ):
        runtime.run_turn(turn.id, turn.owner)
    result = store.get(turn.id).result
    assert result["status"] == "failed"
    assert result["error_kind"] == "insufficient_tokens"
    assert "-5" in result["error"]
    config.assert_not_called()


def test_chat_accepts_a_zero_balance(empty_account):
    turn = _submit(empty_account)
    plan = ChatTurnKind().prepare(turn)
    assert plan.model == "gpt-5.1"
    runtime.stop_turn(turn.id, turn.clerk_user_id)
