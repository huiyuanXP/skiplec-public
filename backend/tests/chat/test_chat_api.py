"""Chat turns and persisted conversation trees."""

from datetime import UTC, datetime
from unittest.mock import MagicMock, patch
from uuid import uuid4

import httpx
import pytest
from sqlmodel import Session

from app.agent_sessions import runtime, store
from app.agent_sessions.kinds import TurnOutcome
from app.chat import routes as chat_routes
from app.chat.citations import apply_citation_markers
from app.chat.service import NewMessage, conversation_service
from app.chat.turns import ChatTurnKind
from app.core.db import engine
from app.core.db_models import LLMProviderConfig
from app.gateway import agent_provider, agent_server
from app.gateway.billing import CallAttribution
from app.gateway.errors import UpstreamError
from app.llm import agent_provider_registry
from app.llm.daemon_client import AgentProviderError as DaemonProviderError
from app.llm.endpoint_config_service import get_endpoint_config

pytestmark = pytest.mark.usefixtures("chat_platform")


def ask(
    account,
    stub,
    *,
    message,
    model="gpt-4o-mini",
    conversation_id=None,
    history=None,
    attachments=None,
    quoted_text=None,
    create=None,
    node=None,
    **options,
):
    """Run the real dispatch target inline with a deterministic Node event stream."""
    parent = None
    if history:
        messages = [
            NewMessage(
                id=uuid4().hex,
                role=item["role"],
                content=item["content"],
                created_at=datetime.now(UTC).replace(tzinfo=None),
                extra_metadata={"attachments": item.get("attachments", [])},
            )
            for item in history
        ]
        conversation_id = conversation_service.create_conversation(account.clerk_id, messages=messages).id
        parent = messages[-1].id
    elif conversation_id:
        tree = account.client.get(f"/api/conversations/{conversation_id}").json()["messages"]
        parent = tree[-1]["id"] if tree else None
    cid = conversation_id or str(uuid4())
    turn_id = uuid4().hex
    body = {
        "turn_id": turn_id,
        "model": model,
        "user_message": {
            "id": uuid4().hex,
            "content": message,
            "parent_id": parent,
            "attachments": attachments,
            "quoted_text": quoted_text,
        },
        "create": create if conversation_id else create or {},
        **options,
    }
    if node is None:
        node = stub.service
        node.events.return_value = [{"event": "text", "delta": "Answer"}, {"event": "result", "stop_reason": "stop"}]
    with (
        patch.object(runtime, "dispatch_turn", lambda turn: runtime.run_turn(turn.id, turn.owner)),
        patch.object(runtime.node_process, "acquire", return_value=node),
        patch.object(runtime.node_process, "prewarm"),
    ):
        response = account.client.post(f"/api/conversations/{cid}/turns", json=body)
    assert response.status_code == 201, response.text
    turn = store.get(turn_id, account.clerk_id)
    assert turn and not turn.active
    return turn


class TestConversationsAPI:
    def test_create_conversation(self, authenticated_client):
        """Test creating a new conversation."""
        response = authenticated_client.post("/api/conversations/")
        assert response.status_code == 200
        data = response.json()
        assert "id" in data
        assert "title" in data
        assert data["title"] == "New Chat"
        assert data["messages"] == []

    def test_list_conversations(self, authenticated_client):
        """Test listing user conversations."""
        # Create a conversation first
        authenticated_client.post("/api/conversations/")

        response = authenticated_client.get("/api/conversations/")
        assert response.status_code == 200
        data = response.json()
        assert isinstance(data, list)
        assert len(data) >= 1

    def test_get_conversation(self, authenticated_client):
        """Test getting a specific conversation."""
        # Create conversation
        create_response = authenticated_client.post("/api/conversations/")
        conv_id = create_response.json()["id"]

        response = authenticated_client.get(f"/api/conversations/{conv_id}")
        assert response.status_code == 200
        data = response.json()
        assert data["id"] == conv_id

    def test_get_nonexistent_conversation(self, authenticated_client):
        """Test getting a conversation that doesn't exist."""
        response = authenticated_client.get("/api/conversations/nonexistent-id")
        assert response.status_code == 404

    def test_delete_conversation(self, authenticated_client):
        """Test deleting a conversation."""
        # Create conversation
        create_response = authenticated_client.post("/api/conversations/")
        conv_id = create_response.json()["id"]

        response = authenticated_client.delete(f"/api/conversations/{conv_id}")
        assert response.status_code == 200
        assert response.json()["success"] == True

        # Verify it's deleted
        get_response = authenticated_client.get(f"/api/conversations/{conv_id}")
        assert get_response.status_code == 404

    def test_update_conversation_title(self, authenticated_client):
        """Test updating a conversation's title."""
        # Create conversation
        create_response = authenticated_client.post("/api/conversations/")
        conv_id = create_response.json()["id"]

        response = authenticated_client.patch(f"/api/conversations/{conv_id}", json={"title": "My Custom Title"})
        assert response.status_code == 200
        assert response.json()["title"] == "My Custom Title"

        # Verify the update persisted
        get_response = authenticated_client.get(f"/api/conversations/{conv_id}")
        assert get_response.json()["title"] == "My Custom Title"

    def test_list_conversations_empty(self, authenticated_client_with_user):
        """Test listing conversations when none exist for new user."""
        client, username = authenticated_client_with_user
        # For a fresh user, should return empty list or just created ones
        response = client.get("/api/conversations/")
        assert response.status_code == 200
        assert isinstance(response.json(), list)

    def test_unauthenticated_conversation_access(self, client, monkeypatch):
        """The hosted edition rejects unauthenticated requests."""
        from app.core.config import settings as app_settings

        monkeypatch.setattr(app_settings, "APP_MODE", "clerk")
        # List
        response = client.get("/api/conversations/")
        assert response.status_code == 401

        # Create
        response = client.post("/api/conversations/")
        assert response.status_code == 401

        # Get specific
        response = client.get("/api/conversations/some-id")
        assert response.status_code == 401

        # Delete
        response = client.delete("/api/conversations/some-id")
        assert response.status_code == 401


def test_unauthenticated_conversation_access(client, monkeypatch):
    """The hosted edition rejects unauthenticated requests."""
    from app.core.config import settings as app_settings

    monkeypatch.setattr(app_settings, "APP_MODE", "clerk")
    # List
    response = client.get("/api/conversations/")
    assert response.status_code == 401

    # Create
    response = client.post("/api/conversations/")
    assert response.status_code == 401

    # Get specific
    response = client.get("/api/conversations/some-id")
    assert response.status_code == 401

    # Delete
    response = client.delete("/api/conversations/some-id")
    assert response.status_code == 401


@pytest.fixture
def queued(monkeypatch):
    dispatch = MagicMock()
    monkeypatch.setattr(runtime, "dispatch_turn", dispatch)
    return dispatch


def _body(**extra):
    return {
        "turn_id": uuid4().hex,
        "model": "gpt-4o-mini",
        "provider": "builtin",
        "user_message": {"id": uuid4().hex, "content": "Explain", "parent_id": None},
        "create": {"title": "First"},
        **extra,
    }


def test_turn_replay_conflicts_and_active_turn(chat_accounts, queued):
    owner, other = chat_accounts
    url = f"/api/conversations/{uuid4()}"
    body = _body(rewrite_of="Paragraph")
    first = owner.client.post(url + "/turns", json=body)
    assert first.status_code == 201, first.text
    assert first.json()["conversation"]["message_count"] == 1
    turn = first.json()["turn"]
    assert turn == {
        "id": body["turn_id"],
        "conversation_id": first.json()["conversation"]["id"],
        "status": "queued",
        "model": body["model"],
        "provider": "builtin",
        "parent_id": body["user_message"]["id"],
        "rewrite_of": "Paragraph",
    }
    assert owner.client.get(url).json()["active_turn"] == turn
    replay = owner.client.post(url + "/turns", json=body)
    assert replay.status_code == 200 and replay.json() == first.json()
    conflict = owner.client.post(url + "/turns", json=_body())
    assert conflict.status_code == 409
    assert conflict.json()["detail"] == {"code": "TURN_ACTIVE", "turn": turn}
    assert other.client.post(url + "/turns", json=body).status_code == 409
    assert other.client.post(url + "/turns", json=_body(create=None)).status_code == 404
    for data in [body, _body(user_message=body["user_message"]), _body(turn_id=body["user_message"]["id"])]:
        foreign = f"/api/conversations/{uuid4()}"
        assert owner.client.post(foreign + "/turns", json=data).status_code == 409
        assert owner.client.get(foreign).status_code == 404
    assert {call.args[0].id for call in queued.call_args_list} == {turn["id"]}
    assert owner.client.delete(url).status_code == 200
    assert store.get(turn["id"]).status == "stopped"
    assert owner.client.post(url + "/turns", json=_body(create=None)).status_code == 404
    messages = conversation_service.get_messages(turn["conversation_id"], owner.clerk_id)
    assert messages == []
    with store.transaction() as tx:
        assert tx.query("SELECT id FROM chat_messages WHERE id = :id", {"id": turn["id"]})


def test_deleting_a_conversation_stops_its_turn_and_restore_keeps_the_reply(chat_accounts, queued):
    owner, _ = chat_accounts
    url = f"/api/conversations/{uuid4()}"
    body = _body()
    assert owner.client.post(url + "/turns", json=body).status_code == 201
    turn = queued.call_args.args[0]
    assert store.append_events(turn.id, turn.owner, [(1, {"type": "text", "delta": "partial answer"})])

    assert owner.client.delete(url).status_code == 200
    assert store.get(turn.id).status == "stopped"
    assert owner.client.get(url).status_code == 404
    restored = owner.client.post(f"/api/html_notes/trash/conversation/{turn.conversation_id}/restore")

    assert restored.status_code == 200, restored.text
    messages = owner.client.get(url).json()["messages"]
    assert [(message["id"], message["status"], message["content"]) for message in messages] == [
        (body["user_message"]["id"], None, "Explain"),
        (turn.id, "stopped", "partial answer"),
    ]


def test_turn_validation_and_rollback(chat_accounts, queued, monkeypatch):
    owner, _ = chat_accounts
    url = f"/api/conversations/{uuid4()}"
    assert owner.client.post(url + "/turns", json=_body(create=None)).status_code == 404
    for body in [
        _body(user_message=None),
        _body(parent_id="both"),
        _body(user_message=None, parent_id="missing"),
        _body(user_message={"id": "bad", "parent_id": "missing", "content": "Question"}),
    ]:
        assert owner.client.post(url + "/turns", json=body).status_code == 422
        assert store.get(body["turn_id"]) is None
        assert owner.client.get(url).status_code == 404
    monkeypatch.setattr(runtime, "draining", lambda: True)
    assert owner.client.post(url + "/turns", json=_body()).status_code == 503
    queued.assert_not_called()


def test_stop_retry_regenerate_and_edit(chat_accounts, queued):
    owner, _ = chat_accounts
    url = f"/api/conversations/{uuid4()}"
    question = _body()
    qid = question["user_message"]["id"]

    def send(body):
        started = owner.client.post(url + "/turns", json=body)
        assert started.status_code == 201, started.text
        turn = store.get(body["turn_id"])
        assert store.append_events(turn.id, turn.owner, [(1, {"type": "text", "delta": "partial"})])
        runtime.stop_turn(turn.id, owner.clerk_id)
        return turn.id

    old = send(question)
    stopped = owner.client.get(url).json()
    assert stopped["active_turn"] is None
    assert stopped["messages"][1]["status"] == "stopped"
    assert stopped["messages"][1]["content"] == "partial"
    sibling = send(_body(user_message=None, parent_id=qid))
    invalid = _body(user_message=None, parent_id=qid, replace_from=qid)
    assert owner.client.post(url + "/turns", json=invalid).status_code == 422
    retry = send(_body(user_message=None, parent_id=qid, replace_from=old))
    edited = _body()
    edit_reply = send(edited)
    tree = owner.client.get(url).json()["messages"]
    assert [(m["id"], m["parent_id"]) for m in tree] == [
        (qid, None),
        (sibling, qid),
        (retry, qid),
        (edited["user_message"]["id"], None),
        (edit_reply, edited["user_message"]["id"]),
    ]
    assert owner.client.get(url).json()["title"] == "First"
    assert not store.get(edit_reply).request.get("first_question")


def _turn_count(conversation_id: str) -> int:
    with store.transaction() as tx:
        rows = tx.query(
            "SELECT count(*) AS count FROM agent_turns WHERE conversation_id = CAST(:id AS text)",
            {"id": conversation_id},
        )
    return int(rows[0]["count"])


def test_retry_rejects_stopped_reply_with_children(chat_accounts, queued):
    owner, _ = chat_accounts
    url = f"/api/conversations/{uuid4()}"
    question = _body()
    qid = question["user_message"]["id"]
    assert owner.client.post(url + "/turns", json=question).status_code == 201
    stopped = queued.call_args.args[0]
    runtime.stop_turn(stopped.id, owner.clerk_id)
    follow_up = _body(user_message={"id": uuid4().hex, "content": "Follow-up", "parent_id": stopped.id})
    assert owner.client.post(url + "/turns", json=follow_up).status_code == 201
    answer = queued.call_args.args[0]
    runtime.stop_turn(answer.id, owner.clerk_id)
    sibling = _body(user_message=None, parent_id=qid)
    assert owner.client.post(url + "/turns", json=sibling).status_code == 201
    sibling_reply = queued.call_args.args[0]
    runtime.stop_turn(sibling_reply.id, owner.clerk_id)

    before = owner.client.get(url).json()
    before_turns = _turn_count(before["id"])
    retry = _body(user_message=None, parent_id=qid, replace_from=stopped.id)
    response = owner.client.post(url + "/turns", json=retry)

    assert response.status_code == 409
    assert response.json()["detail"] == {"code": "REPLY_NOT_REPLACEABLE"}
    after = owner.client.get(url).json()
    assert after == before
    assert [m["id"] for m in after["messages"]] == [
        qid,
        stopped.id,
        follow_up["user_message"]["id"],
        answer.id,
        sibling_reply.id,
    ]
    assert _turn_count(before["id"]) == before_turns
    assert store.get(retry["turn_id"], owner.clerk_id) is None


def test_retry_rejects_completed_reply(chat_accounts, queued):
    owner, _ = chat_accounts
    url = f"/api/conversations/{uuid4()}"
    question = _body()
    qid = question["user_message"]["id"]
    assert owner.client.post(url + "/turns", json=question).status_code == 201
    completed = queued.call_args.args[0]
    outcome = TurnOutcome("completed", "Answer", [], {})
    assert store.settle(
        completed.id,
        "completed",
        {},
        owner=completed.owner,
        by="owner",
        write=lambda tx, t: ChatTurnKind().save(tx, t, outcome),
    )

    before = owner.client.get(url).json()
    assert before["messages"][1]["status"] is None
    before_turns = _turn_count(before["id"])
    retry = _body(user_message=None, parent_id=qid, replace_from=completed.id)
    response = owner.client.post(url + "/turns", json=retry)

    assert response.status_code == 409
    assert response.json()["detail"] == {"code": "REPLY_NOT_REPLACEABLE"}
    assert owner.client.get(url).json() == before
    assert _turn_count(before["id"]) == before_turns
    assert store.get(retry["turn_id"], owner.clerk_id) is None


def test_retry_rejects_reply_already_replaced(chat_accounts, queued):
    owner, _ = chat_accounts
    url = f"/api/conversations/{uuid4()}"
    question = _body()
    qid = question["user_message"]["id"]
    assert owner.client.post(url + "/turns", json=question).status_code == 201
    stopped = queued.call_args.args[0]
    runtime.stop_turn(stopped.id, owner.clerk_id)
    first_retry = _body(user_message=None, parent_id=qid, replace_from=stopped.id)
    assert owner.client.post(url + "/turns", json=first_retry).status_code == 201
    replacement = queued.call_args.args[0]
    runtime.stop_turn(replacement.id, owner.clerk_id)

    before = owner.client.get(url).json()
    before_turns = _turn_count(before["id"])
    stale_retry = _body(user_message=None, parent_id=qid, replace_from=stopped.id)
    response = owner.client.post(url + "/turns", json=stale_retry)

    assert response.status_code == 409
    assert response.json()["detail"] == {"code": "REPLY_NOT_REPLACEABLE"}
    after = owner.client.get(url).json()
    assert after == before
    assert [m["id"] for m in after["messages"]] == [qid, replacement.id]
    assert _turn_count(before["id"]) == before_turns
    assert store.get(stale_retry["turn_id"], owner.clerk_id) is None


def test_retry_replaces_stopped_and_failed_leaves(chat_accounts, queued):
    owner, _ = chat_accounts
    url = f"/api/conversations/{uuid4()}"
    question = _body()
    qid = question["user_message"]["id"]
    assert owner.client.post(url + "/turns", json=question).status_code == 201
    stopped = queued.call_args.args[0]
    runtime.stop_turn(stopped.id, owner.clerk_id)
    retry = _body(user_message=None, parent_id=qid, replace_from=stopped.id)
    assert owner.client.post(url + "/turns", json=retry).status_code == 201
    stopped_replacement = queued.call_args.args[0]
    runtime.stop_turn(stopped_replacement.id, owner.clerk_id)
    assert [m["id"] for m in owner.client.get(url).json()["messages"]] == [qid, stopped_replacement.id]

    second_question = _body(user_message={"id": uuid4().hex, "content": "Second", "parent_id": None})
    second_qid = second_question["user_message"]["id"]
    assert owner.client.post(url + "/turns", json=second_question).status_code == 201
    failed = queued.call_args.args[0]
    outcome = TurnOutcome("failed", "", [], {})
    assert store.settle(
        failed.id, "failed", {}, owner=failed.owner, by="owner", write=lambda tx, t: ChatTurnKind().save(tx, t, outcome)
    )
    failed_retry = _body(user_message=None, parent_id=second_qid, replace_from=failed.id)
    assert owner.client.post(url + "/turns", json=failed_retry).status_code == 201
    failed_replacement = queued.call_args.args[0]
    runtime.stop_turn(failed_replacement.id, owner.clerk_id)

    messages = owner.client.get(url).json()["messages"]
    assert [(m["id"], m["parent_id"], m["status"]) for m in messages] == [
        (qid, None, None),
        (stopped_replacement.id, qid, "stopped"),
        (second_qid, None, None),
        (failed_replacement.id, second_qid, "stopped"),
    ]


def test_recover_lost_reply_preserves_feedback(chat_accounts, queued):
    owner, _ = chat_accounts
    url = f"/api/conversations/{uuid4()}"
    body = _body(rewrite_of="rewrite")
    assert owner.client.post(url + "/turns", json=body).status_code == 201
    turn = queued.call_args.args[0]
    with store.transaction() as tx:
        tx.execute(
            "UPDATE agent_turns SET created_at = CURRENT_TIMESTAMP - INTERVAL '1 hour' WHERE id = :id", {"id": turn.id}
        )
    runtime.settle_expired(turn)
    assert owner.client.get(url).json()["messages"][1]["status"] == "failed"
    assert owner.client.put(f"{url}/messages/{turn.id}/feedback", json={"rating": "up"}).status_code == 200
    outcome = TurnOutcome(
        "completed",
        "recovered",
        [{"id": "tool"}],
        {"title": "Recovered", "truncated": True},
        usage={"prompt_tokens": 10, "completion_tokens": 8, "cost": 0.5},
        output_truncated=True,
    )
    assert store.settle(
        turn.id, "completed", {}, owner=turn.owner, by="owner", write=lambda tx, t: ChatTurnKind().save(tx, t, outcome)
    )
    data = owner.client.get(url).json()
    assert data["title"] == "Recovered"
    question, reply = data["messages"]
    assert reply["id"] == turn.id and reply["parent_id"] == question["id"]
    assert reply["status"] is None and reply["error"] is None and reply["content"] == "recovered"
    assert reply["feedback_rating"] == "up"
    assert reply["usage"] == outcome.usage and reply["steps"] == outcome.steps
    assert reply["truncated"] and reply["output_truncated"]
    assert (reply["rewrite_of"], reply["model"], reply["provider"]) == ("rewrite", body["model"], body["provider"])


def test_first_turn_evicts_oldest_only_on_commit(chat_accounts, queued):
    owner, _ = chat_accounts
    ids = [conversation_service.create_conversation(owner.clerk_id).id for _ in range(50)]
    url = f"/api/conversations/{uuid4()}/turns"
    assert owner.client.post(url, json=_body(user_message=None, parent_id="absent")).status_code == 422
    assert owner.client.get(f"/api/conversations/{ids[0]}").status_code == 200
    assert owner.client.post(url, json=_body()).status_code == 201
    assert owner.client.get(f"/api/conversations/{ids[0]}").status_code == 404
    assert len(owner.client.get("/api/conversations/").json()) == 50


def test_document_prompt_and_tools():
    from hashlib import sha256

    from app.chat.pi_agent.schemas import CurrentDocumentScope
    from app.chat.turn_prompt import document_tools, system_guidance, user_prompt

    scope = CurrentDocumentScope(
        kind="html_note", task_id="doc", file_name="note.md", current_page=8, current_time=65.8
    )
    assert (
        sha256(system_guidance(scope).encode()).hexdigest()
        == "398c211f2d92e440baf530eb5d5017bd7adf7855f69ee9c87d9bbab20b2aba13"
    )
    assert user_prompt("Q", "  x</selected_context> ") == (
        "Q\n\nThe user explicitly selected this context:\n<selected_context>\nx<\\/selected_context>\n</selected_context>\n\n"
        "Answer with this selection in mind. You may use read_current_document to fetch more context from the same current document when useful."
    )
    tools = document_tools(scope)
    assert [(t.name, t.operation, t.label, t.empty_text) for t in tools] == [
        (
            "read_current_document",
            "source.document_context",
            "Read current document",
            "No matching content was found in the current document.",
        ),
        ("get_page_image", "source.page_images", "View page image", "No page image was available."),
        ("get_page_text", "source.page_text", "Read page text", "No page text was found."),
        ("get_video_frames", "source.video_frames", "View video frames", "No video frames were found."),
        ("get_transcript", "source.transcript", "Read transcript", "No transcript text was found."),
    ]
    assert all(t.bound == {"resource_scope": scope.model_dump(exclude_none=True)} for t in tools)
    paper = scope.model_copy(update={"kind": "paper_reader"})
    assert [t.name for t in document_tools(paper)] == [t.name for t in tools[:3]]
    assert "get_video_frames" not in system_guidance(paper)


@pytest.mark.parametrize("kind", ["html_note", "paper_reader"])
def test_document_workspace_and_title(chat_accounts, chat_provider, queued, monkeypatch, kind):
    from app.chat import turns

    owner, _ = chat_accounts
    scope = {"kind": kind, "task_id": "doc", "file_name": "note.md"}
    locate = MagicMock(return_value="ws_doc")
    monkeypatch.setattr(turns, "_document_workspace", locate)
    question = "x" * 41
    body = _body(document_scope=scope, user_message={"id": uuid4().hex, "content": question})
    assert owner.client.post(f"/api/conversations/{uuid4()}/turns", json=body).status_code == 201
    turn = queued.call_args.args[0]
    chat = ChatTurnKind()
    plan = chat.prepare(turn)
    assert plan.workspaces == {"ws_doc"}
    assert locate.call_args.args[1].user.clerk_user_id == owner.clerk_id
    assert (plan.max_tokens, plan.max_turns, plan.max_tool_result_chars, plan.max_context_chars, plan.temperature) == (
        16384,
        8,
        20000,
        360000,
        0.7,
    )
    outcome = TurnOutcome("completed", "*slides-[abcd1234_003]", [], plan.meta)
    final = chat.finish(turn, plan, outcome, lambda: True)
    assert final.meta["title"] == question[:40] + "..."
    assert final.content == outcome.content
    chat_provider.get_service_for_config.assert_not_called()
    locate.return_value = None
    with pytest.raises(turns.TurnRejected, match="Current document not found"):
        chat.prepare(turn)


def test_thinking_high_sets_effort_and_larger_output_limit(chat_accounts, chat_provider, queued):
    owner, _ = chat_accounts
    assert owner.client.post(f"/api/conversations/{uuid4()}/turns", json=_body()).status_code == 201
    turn = queued.call_args.args[0]
    turn.request["thinking"] = "high"
    plan = ChatTurnKind().prepare(turn)
    assert (plan.effort, plan.max_tokens) == ("high", 32768)


def test_empty_thinking_keeps_default_effort_and_output_limit(chat_accounts, chat_provider, queued):
    owner, _ = chat_accounts
    assert owner.client.post(f"/api/conversations/{uuid4()}/turns", json=_body()).status_code == 201
    turn = queued.call_args.args[0]
    turn.request["thinking"] = ""
    plan = ChatTurnKind().prepare(turn)
    assert (plan.effort, plan.max_tokens) == (None, 16384)


def test_plain_chat_ignores_low_effort_vendor_hosts(chat_accounts, chat_provider, queued, monkeypatch):
    from app.core.config import settings as app_settings

    monkeypatch.setattr(app_settings, "LOW_EFFORT_HOSTS", "campus.example.test")
    owner, _ = chat_accounts
    body = _body(model="glm-5.3-flash")
    assert owner.client.post(f"/api/conversations/{uuid4()}/turns", json=body).status_code == 201
    turn = queued.call_args.args[0]
    plan = ChatTurnKind().prepare(turn)
    assert (plan.effort, plan.max_tokens) == (None, 16384)


def test_turn_attribution_is_fixed_by_the_server(chat_accounts, chat_provider, queued):
    owner, _ = chat_accounts
    body = _body(purpose="gateway_compat_reserve", plugin="cheatsheet")
    assert owner.client.post(f"/api/conversations/{uuid4()}/turns", json=body).status_code == 201
    turn = queued.call_args.args[0]
    assert "purpose" not in turn.request and "plugin" not in turn.request
    assert ChatTurnKind().prepare(turn).attribution == CallAttribution("chat")


def test_unauthenticated_turn_submission_is_rejected(client, monkeypatch, queued):
    from app.core.config import settings as app_settings

    monkeypatch.setattr(app_settings, "APP_MODE", "clerk")
    chat_response = client.post(f"/api/conversations/{uuid4()}/turns", json=_body())
    study_response = client.post(
        "/api/vibe-study/notes/note-1/turns",
        json={
            "turn_id": "turn-12345678",
            "scope": {"kind": "html_note", "task_id": "note-1", "file_name": "note.md"},
            "model": "gpt-4o-mini",
            "input": {"kind": "explain"},
        },
    )
    assert (chat_response.status_code, study_response.status_code) == (401, 401)
    queued.assert_not_called()


def test_start_turn_saves_the_model_source_and_thinking(local_chat_account, queued, store_endpoint):
    owner = local_chat_account
    store_endpoint(owner.clerk_id, "openrouter", model_ids=["gpt-5"], is_active=True)
    url = f"/api/conversations/{uuid4()}"
    body = _body(model="gpt-5", provider="openrouter", thinking="high")

    started = owner.client.post(url + "/turns", json=body)

    assert started.status_code == 201, started.text
    conversation = started.json()["conversation"]
    assert (conversation["model"], conversation["provider"], conversation["thinking"]) == (
        "gpt-5",
        "openrouter",
        "high",
    )
    turn = store.get(body["turn_id"], owner.clerk_id)
    assert turn is not None and turn.request["thinking"] == "high"
    fetched = owner.client.get(url).json()
    assert (fetched["provider"], fetched["thinking"]) == ("openrouter", "high")


def test_a_finished_reply_keeps_the_model_chosen_while_it_ran(
    local_chat_account, chat_provider, queued, store_endpoint
):
    owner = local_chat_account
    store_endpoint(owner.clerk_id, "openrouter", model_ids=["gpt-5"], is_active=True)
    url = f"/api/conversations/{uuid4()}"
    assert owner.client.post(url + "/turns", json=_body(model="gpt-5", provider="openrouter")).status_code == 201
    turn = queued.call_args.args[0]
    chosen = {"model": "glm-5", "provider": "second"}
    assert owner.client.patch(url, json=chosen).status_code == 200

    outcome = TurnOutcome("completed", "Answer", [], {})
    assert store.settle(
        turn.id, "completed", {}, owner=turn.owner, by="owner", write=lambda tx, t: ChatTurnKind().save(tx, t, outcome)
    )

    fetched = owner.client.get(url).json()
    assert (fetched["model"], fetched["provider"]) == ("glm-5", "second")


_EXTERNAL_SOURCE = "agent:antigravity"
_EXTERNAL_MODEL = "deepseek-v4.1-flash"


def _external_catalog(*thinking: str) -> list[dict]:
    return [
        {
            "id": "antigravity",
            "label": "Antigravity",
            "extends": "antigravity",
            "description": "",
            "models": [
                {
                    "id": _EXTERNAL_MODEL,
                    "label": "DeepSeek V4.1 Flash",
                    "thinking_options": [
                        {"id": level, "label": level.title()} for level in thinking
                    ],
                }
            ],
            "modes": [],
            "thinking_options": [],
            "status": {"available": True, "code": "", "reason": ""},
            "capabilities": {
                "images": True,
                "structured_output": "native",
                "streaming": True,
                "sessions": True,
            },
        }
    ]


class _ExternalDaemon:
    def __init__(self) -> None:
        self.calls: list[dict] = []

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return None

    def close(self) -> None:
        return None

    def stream(self, **kwargs):
        self.calls.append(kwargs)
        yield {
            "type": "result",
            "text": "Answer",
            "usage": {"input_tokens": 2, "output_tokens": 1},
        }


def _external_turn(thinking: str) -> dict:
    return {
        "turn_id": uuid4().hex,
        "model": _EXTERNAL_MODEL,
        "provider": _EXTERNAL_SOURCE,
        "thinking": thinking,
        "user_message": {"id": uuid4().hex, "content": "Explain", "parent_id": None},
        "create": {"title": "First"},
    }


def test_patch_checks_thinking_against_the_source_it_saves(
    chat_accounts, self_hosted_edition, monkeypatch
):
    owner, _ = chat_accounts
    monkeypatch.setattr(
        agent_provider_registry, "_load_daemon_catalog", lambda: _external_catalog("low", "medium", "high")
    )
    created = owner.client.post(
        "/api/conversations/",
        json={"model": _EXTERNAL_MODEL, "provider": _EXTERNAL_SOURCE, "thinking": "low"},
    )
    assert created.status_code == 200, created.text
    url = f"/api/conversations/{created.json()['id']}"

    rejected = owner.client.patch(
        url, json={"model": _EXTERNAL_MODEL, "provider": _EXTERNAL_SOURCE, "thinking": "max"}
    )

    assert rejected.status_code == 422
    assert rejected.json()["detail"] == (
        f"Model '{_EXTERNAL_MODEL}' supports these thinking efforts: low, medium, high"
    )


def test_external_agent_accepts_a_catalog_thinking_effort(
    chat_accounts, self_hosted_edition, monkeypatch
):
    owner, _ = chat_accounts
    monkeypatch.setattr(
        agent_provider_registry, "_load_daemon_catalog", lambda: _external_catalog("low", "medium", "high")
    )
    daemon = _ExternalDaemon()
    monkeypatch.setattr(agent_provider, "DaemonClient", lambda *args, **kwargs: daemon)
    monkeypatch.setattr(runtime, "dispatch_turn", lambda turn: runtime.run_turn(turn.id, turn.owner))

    response = owner.client.post(f"/api/conversations/{uuid4()}/turns", json=_external_turn("medium"))

    assert response.status_code == 201, response.text
    assert len(daemon.calls) == 1
    assert daemon.calls[0]["provider"] == "antigravity"
    assert daemon.calls[0]["model"] == _EXTERNAL_MODEL
    assert daemon.calls[0]["effort"] == "medium"


def test_external_agent_rejects_a_thinking_effort_the_catalog_does_not_offer(
    chat_accounts, self_hosted_edition, queued, monkeypatch
):
    owner, _ = chat_accounts
    monkeypatch.setattr(
        agent_provider_registry, "_load_daemon_catalog", lambda: _external_catalog("low", "high")
    )
    body = _external_turn("medium")

    rejected = owner.client.post(f"/api/conversations/{uuid4()}/turns", json=body)

    assert rejected.status_code == 422
    assert rejected.json()["detail"] == (
        f"Model '{_EXTERNAL_MODEL}' supports these thinking efforts: low, high"
    )
    assert store.get(body["turn_id"], owner.clerk_id) is None


def test_external_agent_offline_reports_the_daemon_reason_for_thinking(
    chat_accounts, self_hosted_edition, queued, monkeypatch
):
    owner, _ = chat_accounts
    reason = (
        "The Skiplec daemon is not running at http://host.docker.internal:17890 "
        "(ConnectError). Start it on the host with 'npm run -s skiplec -- daemon start'."
    )

    def offline() -> list[dict]:
        raise DaemonProviderError("provider_unavailable", reason)

    monkeypatch.setattr(agent_provider_registry, "_load_daemon_catalog", offline)

    response = owner.client.post(
        f"/api/conversations/{uuid4()}/turns", json=_external_turn("medium")
    )

    assert response.status_code == 503
    assert response.json()["detail"] == reason
    assert "thinking" not in response.json()["detail"]


def test_start_turn_rejects_an_unsupported_thinking_effort(chat_accounts, queued):
    owner, _ = chat_accounts
    url = f"/api/conversations/{uuid4()}"
    body = _body(model="gpt-5", provider="openrouter", thinking="max")

    rejected = owner.client.post(url + "/turns", json=body)

    assert rejected.status_code == 422
    assert "minimal, low, medium, high" in rejected.json()["detail"]
    assert owner.client.get(url).status_code == 404


def test_citation_marker_drops_a_trailing_closer_star():
    converted = apply_citation_markers("结论 *slides-[be1eb014_004]*。后文")

    assert 'data-page="4"' in converted
    assert "</span>*" not in converted


def test_branch_history_quote_and_citations(chat_accounts, chat_provider, queued):
    owner, _ = chat_accounts
    url = f"/api/conversations/{uuid4()}"
    body = _body()
    assert owner.client.post(url + "/turns", json=body).status_code == 201
    chat = ChatTurnKind()
    first = queued.call_args.args[0]
    plan = chat.prepare(first)
    assert not plan.tools and not plan.workspaces
    final = chat.finish(first, plan, TurnOutcome("completed", "*slides-[abcd1234_003]", [], plan.meta), lambda: False)
    assert 'data-page="3"' in final.content
    assert "title" not in final.meta
    chat_provider.get_service_for_config.assert_not_called()
    runtime.stop_turn(first.id, owner.clerk_id)
    messages = [{"role": "assistant", "content": str(i), "id": uuid4().hex} for i in range(51)]
    messages.extend(
        [
            {"id": uuid4().hex, "role": "user", "content": "previous", "quoted_text": "context"},
            {"id": uuid4().hex, "role": "assistant", "content": "discard", "status": "failed"},
            {"id": uuid4().hex, "role": "assistant", "content": ""},
            {"id": uuid4().hex, "role": "assistant", "content": "sibling", "parent_id": None},
        ]
    )
    assert owner.client.post(url + "/messages", json={"messages": messages}).status_code == 200
    next_body = _body(user_message={"id": uuid4().hex, "parent_id": messages[-2]["id"], "content": "next"})
    assert owner.client.post(url + "/turns", json=next_body).status_code == 201
    plan = chat.prepare(queued.call_args.args[0])
    assert len(plan.messages) == 51
    assert plan.messages[0]["content"] == "2"
    assert plan.messages[-2]["content"] == "previous\n\n[Referenced context from note]:\ncontext"
    assert plan.messages[-1]["content"] == "next"


class _GatewayNode:
    """Node child stand-in that sends one gateway chat request, as the pi CLI does."""

    def events(self, payload):
        gateway = payload["gateway"]
        httpx.post(
            f"{gateway['url']}/chat/completions",
            headers={"Authorization": f"Bearer {gateway['token']}"},
            json={
                "model": payload["model"]["id"],
                "messages": [{"role": "user", "content": "Hello"}],
                "stream": True,
            },
            timeout=5.0,
        )
        yield {"event": "error", "kind": "failed", "message": "upstream refused the account"}

    def close(self):
        return None

    def terminate(self):
        return None


def test_chat_turn_reports_an_upstream_key_rejection(chat_accounts, chat_provider, monkeypatch):
    owner, _ = chat_accounts
    message = (
        "The model service rejected the API key (HTTP 401). "
        "Update the key in Settings → Models, then try again."
    )
    prepared = MagicMock(model="gpt-4o-mini")
    prepared.stream.side_effect = UpstreamError(
        message,
        upstream_status=401,
        call_id="call_1",
        upstream_error_kind="invalid_key",
    )
    monkeypatch.setattr(agent_server, "prepare_chat", MagicMock(return_value=prepared))

    turn = ask(owner, chat_provider, message="Hello", node=_GatewayNode())

    assert turn.status == "failed"
    assert turn.result["error"] == message
    assert turn.result["client_error"] is True


def test_start_turn_rejects_a_model_the_endpoint_does_not_list(local_chat_account, queued, store_endpoint):
    owner = local_chat_account
    store_endpoint(owner.clerk_id, "endpoint-b", model_ids=["only-a"], is_active=True)
    body = _body(model="deepseek-v4.1-flash", provider="endpoint-b")

    rejected = owner.client.post(f"/api/conversations/{uuid4()}/turns", json=body)

    assert rejected.status_code == 422, rejected.text
    detail = rejected.json()["detail"]
    assert (detail["code"], detail["endpoint_id"], detail["model"]) == (
        "model_unavailable",
        "endpoint-b",
        "deepseek-v4.1-flash",
    )
    assert store.get(body["turn_id"], owner.clerk_id) is None
    queued.assert_not_called()


def test_resending_a_turn_succeeds_after_its_model_is_removed(local_chat_account, queued, store_endpoint):
    owner = local_chat_account
    row = store_endpoint(owner.clerk_id, "endpoint-b", model_ids=["only-a"], is_active=True)
    url = f"/api/conversations/{uuid4()}"
    body = _body(model="only-a", provider="endpoint-b")
    first = owner.client.post(url + "/turns", json=body)
    assert first.status_code == 201, first.text

    with Session(engine) as session:
        row = session.get(LLMProviderConfig, row.id)
        row.model_ids = []
        session.commit()

    replay = owner.client.post(url + "/turns", json=body)

    assert replay.status_code == 200, replay.text
    assert replay.json()["turn"]["id"] == body["turn_id"]
    assert replay.json()["turn"] == first.json()["turn"]


def test_upstream_503_reports_its_status_without_the_upstream_body(
    local_chat_account, chat_provider, store_endpoint, monkeypatch
):
    owner = local_chat_account
    store_endpoint(owner.clerk_id, "endpoint-a", model_ids=["gpt-4o-mini"], is_active=True)
    prepared = MagicMock(model="gpt-4o-mini")
    prepared.stream.side_effect = UpstreamError(
        "Upstream returned HTTP 503",
        upstream_status=503,
        detail="secret upstream body",
    )
    monkeypatch.setattr(agent_server, "prepare_chat", MagicMock(return_value=prepared))

    turn = ask(
        owner,
        chat_provider,
        message="Hello",
        model="gpt-4o-mini",
        provider="endpoint-a",
        node=_GatewayNode(),
    )

    assert turn.status == "failed"
    assert turn.result["error"] == "Upstream returned HTTP 503"
    assert "secret upstream body" not in str(turn.result)
    assert turn.result["client_error"] is False


def test_endpoint_without_an_api_key_says_where_to_add_it(
    local_chat_account, store_endpoint, monkeypatch
):
    owner = local_chat_account
    store_endpoint(
        owner.clerk_id,
        "endpoint-a",
        display_name="Lab",
        api_key="",
        model_ids=["gpt-4o-mini"],
        is_active=True,
    )
    config = get_endpoint_config(owner.clerk_id, "endpoint-a", "gpt-4o-mini")
    monkeypatch.setattr(chat_routes.gpt_handler, "get_endpoint_config", lambda *args, **kwargs: config)

    turn = ask(
        owner,
        MagicMock(),
        message="Hello",
        model="gpt-4o-mini",
        provider="endpoint-a",
        node=_GatewayNode(),
    )

    assert turn.status == "failed"
    assert turn.result["error"] == "Lab is not configured. Add its API key in Settings → Models."
    assert turn.result["client_error"] is True


def test_hosted_upstream_503_stays_generic(chat_accounts, chat_provider, monkeypatch):
    owner, _ = chat_accounts
    prepared = MagicMock(model="gpt-4o-mini")
    prepared.stream.side_effect = UpstreamError(
        "Upstream returned HTTP 503",
        upstream_status=503,
        detail="secret upstream body",
    )
    monkeypatch.setattr(agent_server, "prepare_chat", MagicMock(return_value=prepared))

    turn = ask(owner, chat_provider, message="Hello", node=_GatewayNode())

    assert turn.status == "failed"
    assert turn.result["error"] == runtime.GENERIC
    assert "503" not in turn.result["error"]
    assert "secret upstream body" not in str(turn.result)
