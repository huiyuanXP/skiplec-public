"""Plugin Agent turns and model calls: gateway metering, purposes, saving and stopping."""

from __future__ import annotations

import json
import shutil
import time
import uuid
from collections.abc import Callable, Iterator
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import httpx
import pytest
from sqlmodel import Session, select

from app.agent_sessions import node_process, runtime, store
from app.auth.access_tokens import verify
from app.auth.dependencies import CurrentUser
from app.core.db import engine
from app.core.db_models import AuthUser, UsageEvent
from app.gateway import endpoints as gateway_endpoints
from app.kernel import plugin_registry
from app.kernel.operations import OperationCaller, OperationError, execute_operation
from app.llm.purpose_registry import PurposeDefinition, register_purpose, unregister_purpose
from app.notes import trash_store
from app.plugin_host.tokens import KernelTransport, plugin_token
from app.shared.s3_service import S3Service
from app.shared.user_paths import get_user_base_dir
from tests.conftest import create_user
from tests.gateway.conftest import gateway_http  # noqa: F401

TERMINAL = {"completed", "stopped", "failed"}

SCRIPT = """
const fs = require('node:fs')
const path = require('node:path')
const readline = require('node:readline')

const CAPTURE = __CAPTURE__
const RELEASE = __RELEASE__
const send = (event) => console.log(JSON.stringify(event))

const lines = readline.createInterface({ input: process.stdin })
lines.once('line', async (line) => {
  const payload = JSON.parse(line)
  const last = payload.messages[payload.messages.length - 1] || {}
  const question = String(last.content || '')
  const name = question.replace(/[^a-zA-Z0-9]+/g, '_') || 'empty'
  fs.mkdirSync(CAPTURE, { recursive: true })
  fs.writeFileSync(path.join(CAPTURE, name + '.json'), JSON.stringify(payload))
  try {
    const response = await fetch(payload.gateway.url + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + payload.gateway.token },
      body: JSON.stringify({ model: payload.model.id, messages: payload.messages, stream: false }),
    })
    if (!response.ok) {
      send({ event: 'error', kind: 'runtime' })
      process.exit(1)
    }
    const body = await response.json()
    const content = body.choices[0].message.content
    send({ event: 'text', delta: content })
    if (question === 'hold') {
      send({ event: 'step', step: { id: 'hold', kind: 'tool', status: 'running' } })
      setInterval(() => {}, 1000)
      return
    }
    if (question === 'gate') {
      const timer = setInterval(() => {
        if (fs.existsSync(RELEASE)) {
          clearInterval(timer)
          send({ event: 'result', stop_reason: 'stop' })
          process.exit(0)
        }
      }, 20)
      return
    }
    if (question === 'truncated') {
      send({ event: 'result', stop_reason: 'length' })
      process.exit(0)
    }
    send({ event: 'result', stop_reason: 'stop' })
    process.exit(0)
  } catch (error) {
    send({ event: 'error', kind: 'runtime' })
    process.exit(1)
  }
})
"""


def _clean_user(user: CurrentUser) -> None:
    with trash_store._transaction(independent=True) as tx:
        params = {"user": user.clerk_user_id}
        for statement in (
            "DELETE FROM plugin_document_links WHERE document_id IN "
            "(SELECT id FROM plugin_documents WHERE clerk_user_id = CAST(:user AS text))",
            "DELETE FROM plugin_documents WHERE clerk_user_id = CAST(:user AS text)",
            "DELETE FROM agent_turn_events WHERE turn_id IN "
            "(SELECT id FROM agent_turns WHERE clerk_user_id = CAST(:user AS text))",
            "DELETE FROM agent_turns WHERE clerk_user_id = CAST(:user AS text)",
            "DELETE FROM task_jobs WHERE clerk_user_id = CAST(:user AS text)",
            "DELETE FROM access_tokens WHERE clerk_user_id = CAST(:user AS text)",
            "DELETE FROM usage_events WHERE clerk_user_id = CAST(:user AS text)",
            "DELETE FROM token_transactions WHERE clerk_user_id = CAST(:user AS text)",
            "DELETE FROM plugin_settings WHERE clerk_user_id = CAST(:user AS text)",
            "DELETE FROM plugin_events WHERE clerk_user_id = CAST(:user AS text)",
            "DELETE FROM auth_users WHERE clerk_user_id = CAST(:user AS text)",
        ):
            tx.execute(statement, params)
        workspace = f"users/{user.username}/plugin_documents"
        for table in ("artifacts", "artifact_heads", "op_records", "workspace_migrations"):
            tx.execute(f"DELETE FROM {table} WHERE workspace = :workspace", {"workspace": workspace})
    try:
        service = S3Service()
        for obj in service.list_files(prefix=f"users/{user.username}/"):
            service.delete_file(obj["name"])
    except Exception:
        pass
    shutil.rmtree(get_user_base_dir(user.username), ignore_errors=True)


@pytest.fixture
def new_user() -> Iterator[Callable[[str], CurrentUser]]:
    created: list[CurrentUser] = []

    def create(prefix: str = "agent") -> CurrentUser:
        username = f"{prefix}_{uuid.uuid4().hex[:10]}"
        clerk_user_id = create_user(username)
        user = CurrentUser(clerk_user_id=clerk_user_id, username=username, role="user")
        created.append(user)
        return user

    yield create
    for user in reversed(created):
        _clean_user(user)


@pytest.fixture
def model(
    gateway_http: dict[str, Any],  # noqa: F811
    configured_platform_provider: dict[str, Any],
    monkeypatch: pytest.MonkeyPatch,
) -> dict[str, Any]:
    """Replace the upstream model API so gateway metering runs against fixed replies."""
    monkeypatch.setattr(gateway_endpoints, "validate_provider_base_url", lambda base_url: base_url)
    state: dict[str, Any] = {"content": "A short answer.", "calls": []}

    def respond(request: httpx.Request) -> httpx.Response:
        state["calls"].append(json.loads(request.content))
        return httpx.Response(
            200,
            json={
                "id": "chatcmpl-test",
                "choices": [
                    {"message": {"role": "assistant", "content": state["content"]}, "finish_reason": "stop"}
                ],
                "usage": {"prompt_tokens": 7, "completion_tokens": 3, "total_tokens": 10},
            },
            request=request,
        )

    gateway_http["handler"] = respond
    return state


def _write_node_script(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> SimpleNamespace:
    capture = tmp_path / "capture"
    release = tmp_path / "release"
    script = tmp_path / "session.cjs"
    script.write_text(
        SCRIPT.replace("__CAPTURE__", json.dumps(str(capture))).replace("__RELEASE__", json.dumps(str(release)))
    )
    monkeypatch.setattr(node_process, "CLI", script)
    monkeypatch.setattr(runtime, "_drain_deadline", float("inf"))
    return SimpleNamespace(capture=capture, release=release)


@pytest.fixture
def node(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    new_user: Callable[[str], CurrentUser],
    plugin_host: Any,
    model: dict[str, Any],
) -> Iterator[SimpleNamespace]:
    fixture = _write_node_script(tmp_path, monkeypatch)
    with runtime.lifespan():
        yield fixture
    assert not runtime._owned
    node_process.close_idle()


@pytest.fixture
def node_outside_api(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    new_user: Callable[[str], CurrentUser],
    plugin_host: Any,
    model: dict[str, Any],
) -> Iterator[SimpleNamespace]:
    fixture = _write_node_script(tmp_path, monkeypatch)
    yield fixture
    runtime._shutdown()
    assert not runtime._owned
    node_process.close_idle()


def _wait_for(predicate: Callable[[], bool], timeout: float = 15.0) -> None:
    deadline = time.monotonic() + timeout
    while not predicate():
        assert time.monotonic() < deadline, "condition did not become true"
        time.sleep(0.01)


def _get(user: CurrentUser, turn_id: str, after: int = 0):
    payload: dict[str, Any] = {"turn_id": turn_id}
    if after:
        payload["after"] = after
    return execute_operation("agent.get", payload, OperationCaller.session(user))


def _wait_turn(user: CurrentUser, turn_id: str, predicate: Callable[[Any], bool], timeout: float = 15.0):
    deadline = time.monotonic() + timeout
    while True:
        result = _get(user, turn_id)
        if predicate(result):
            return result
        assert time.monotonic() < deadline, f"turn {turn_id} stayed {result.status}: {result.error}"
        time.sleep(0.01)


def _has_text(result: Any) -> bool:
    return any(item["event"].get("type") == "text" for item in result.events)


def _turn_id(payload: Any) -> str:
    return payload["turn_id"] if isinstance(payload, dict) else payload.turn_id


def _read_capture(path: Path, timeout: float = 15.0) -> dict[str, Any]:
    deadline = time.monotonic() + timeout
    while True:
        if path.exists():
            try:
                return json.loads(path.read_text())
            except ValueError:
                pass
        assert time.monotonic() < deadline, f"capture {path.name} was not written"
        time.sleep(0.01)


def _cards(user: CurrentUser) -> list[Any]:
    listed = execute_operation("plugin_document.list", {"collection": "cards"}, OperationCaller.session(user))
    return listed.documents


def _usage_rows(user: CurrentUser) -> list[dict[str, Any]]:
    with Session(engine) as session:
        rows = session.exec(
            select(UsageEvent).where(UsageEvent.clerk_user_id == user.clerk_user_id).order_by(UsageEvent.created_at)
        ).all()
        return [
            {"purpose": row.purpose, "plugin": row.plugin, "status": row.status, "model": row.model}
            for row in rows
        ]


def _set_balance(user: CurrentUser, value: float) -> None:
    with Session(engine) as session:
        row = session.exec(select(AuthUser).where(AuthUser.clerk_user_id == user.clerk_user_id)).first()
        assert row is not None
        row.token_balance = value
        session.add(row)
        session.commit()


def _invoke_model(user: CurrentUser, payload: dict[str, Any]) -> httpx.Response:
    info = plugin_registry.get_plugin("sample-kit")
    assert info is not None
    with plugin_token(info, OperationCaller.session(user), read_only=False, ttl=30) as token:
        with httpx.Client(
            base_url="http://skiplec",
            transport=KernelTransport(),
            headers={"Authorization": f"Bearer {token}"},
        ) as http:
            return http.post("/operations/model.invoke", json=payload)


def test_summarize_uses_the_gateway_and_records_plugin_usage(
    plugin_host: Any, model: dict[str, Any], new_user: Callable[[str], CurrentUser]
) -> None:
    user = new_user()
    model["content"] = "A short summary."

    result = execute_operation("sample-kit.summarize", {"text": "Skiplec study notes"}, OperationCaller.session(user))

    reply = result.model_dump()
    assert reply["text"] == "A short summary."
    assert (reply["model"], reply["provider"]) == ("gpt-4o-mini", "builtin")
    assert (reply["prompt_tokens"], reply["completion_tokens"]) == (7, 3)
    assert len(model["calls"]) == 1
    assert _usage_rows(user) == [
        {"purpose": "sample_summary", "plugin": "sample-kit", "status": "success", "model": "gpt-4o-mini"}
    ]


@pytest.mark.parametrize(
    ("purpose", "other"),
    [
        ("note_generation", None),
        ("other_summary", PurposeDefinition("other_summary", plugin="other-kit", usage_label={"en": "Other"})),
    ],
    ids=["kernel-purpose", "other-plugin-purpose"],
)
def test_model_invoke_rejects_purposes_outside_the_calling_plugin(
    plugin_host: Any,
    new_user: Callable[[str], CurrentUser],
    purpose: str,
    other: PurposeDefinition | None,
) -> None:
    user = new_user()
    if other is not None:
        register_purpose(other)
    try:
        response = _invoke_model(
            user,
            {"purpose": purpose, "messages": [{"role": "user", "content": "Hello"}]},
        )
    finally:
        if other is not None:
            unregister_purpose(other.purpose_id)

    assert response.status_code == 403
    body = response.json()
    assert (body["code"], body["status"]) == ("forbidden", 403)
    assert body["detail"] == "The purpose must belong to the calling plugin"


def test_model_invoke_rejects_a_reply_that_misses_the_output_schema(
    plugin_host: Any, model: dict[str, Any], new_user: Callable[[str], CurrentUser]
) -> None:
    user = new_user()
    model["content"] = '{"answer": 1}'

    response = _invoke_model(
        user,
        {
            "purpose": "sample_summary",
            "messages": [{"role": "user", "content": "Hello"}],
            "output_schema": {
                "type": "object",
                "properties": {"answer": {"type": "string"}},
                "required": ["answer"],
            },
        },
    )

    assert response.status_code == 502
    body = response.json()
    assert (body["code"], body["status"]) == ("model_reply_invalid", 502)


def test_model_invoke_preserves_insufficient_balance(
    plugin_host: Any, model: dict[str, Any], new_user: Callable[[str], CurrentUser]
) -> None:
    user = new_user()
    _set_balance(user, -1.0)

    response = _invoke_model(
        user,
        {"purpose": "sample_summary", "messages": [{"role": "user", "content": "Hello"}]},
    )

    assert response.status_code == 402
    body = response.json()
    assert (body["code"], body["status"]) == ("insufficient_balance", 402)
    assert model["calls"] == []


def test_discuss_turn_uses_lookup_saves_answer_and_records_usage(
    node: SimpleNamespace, model: dict[str, Any], new_user: Callable[[str], CurrentUser]
) -> None:
    user = new_user()
    other = new_user()
    payload = execute_operation("sample-kit.discuss", {"question": "gate"}, OperationCaller.session(user))
    turn_id = _turn_id(payload)

    capture = _read_capture(node.capture / "gate.json")
    assert capture["system"] == "Answer the question in a short paragraph."
    assert capture["messages"] == [{"role": "user", "content": "gate"}]
    assert [(tool["name"], tool["label"], tool["operation"], tool["bound"]) for tool in capture["tools"]] == [
        ("sample_kit_lookup", "sample-kit.lookup", "sample-kit.lookup", {})
    ]
    caller = verify(capture["mcp"]["token"])
    assert caller is not None
    assert caller.user.clerk_user_id == user.clerk_user_id
    assert (caller.plugin_id, caller.write_tier) == ("sample-kit", "read")

    node.release.write_text("go")
    result = _wait_turn(user, turn_id, lambda item: item.status in TERMINAL)
    assert result.status == "completed"
    assert result.error is None
    assert result.content == "A short answer."
    assert not result.output_truncated
    assert [item["event"]["type"] for item in result.events] == ["meta", "text"]
    assert result.next == result.events[-1]["seq"]
    page = _get(user, turn_id, after=result.events[0]["seq"])
    assert [item["seq"] for item in page.events] == [result.events[-1]["seq"]]

    docs = _cards(user)
    assert len(docs) == 1
    doc = docs[0]
    assert (doc.plugin_id, doc.collection, doc.key, doc.title) == ("sample-kit", "cards", "answer", "answer")
    content = execute_operation("plugin_document.get", {"document_id": doc.id}, OperationCaller.session(user))
    assert content.markdown == "A short answer."
    assert content.data == {"front": "A short answer."}
    assert _usage_rows(user) == [
        {"purpose": "sample_chat", "plugin": "sample-kit", "status": "success", "model": "gpt-4o-mini"}
    ]
    with pytest.raises(OperationError) as caught:
        _get(other, turn_id)
    assert (caught.value.status_code, caught.value.code) == (404, "not_found")


def test_turn_started_outside_the_api_is_run_by_the_api(
    node_outside_api: SimpleNamespace, model: dict[str, Any], new_user: Callable[[str], CurrentUser]
) -> None:
    user = new_user()
    payload = execute_operation("sample-kit.discuss", {"question": "outside"}, OperationCaller.session(user))
    turn_id = _turn_id(payload)
    returned = payload if isinstance(payload, dict) else payload.model_dump()

    assert returned["status"] == "queued"
    queued = store.get(turn_id)
    assert (queued.status, queued.owner) == ("queued", None)
    assert model["calls"] == []
    assert not (node_outside_api.capture / "outside.json").exists()
    with store.transaction() as tx:
        tx.execute(
            "UPDATE agent_turns SET created_at = CURRENT_TIMESTAMP - INTERVAL '2 hours' WHERE id = :id",
            {"id": turn_id},
        )
    aged = store.get(turn_id)
    assert (aged.owner, aged.stale) == (None, False)
    assert aged not in store.expired()

    with runtime.lifespan():
        result = _wait_turn(user, turn_id, lambda item: item.status in TERMINAL)

    assert (result.status, result.content) == ("completed", "A short answer.")
    docs = _cards(user)
    assert [(doc.plugin_id, doc.key, doc.title) for doc in docs] == [("sample-kit", "answer", "answer")]
    content = execute_operation("plugin_document.get", {"document_id": docs[0].id}, OperationCaller.session(user))
    assert content.markdown == "A short answer."
    assert len(model["calls"]) == 1


def test_truncated_answer_is_reported_to_the_plugin_and_agent_get(
    node: SimpleNamespace, model: dict[str, Any], new_user: Callable[[str], CurrentUser]
) -> None:
    user = new_user()
    model["content"] = "A long answer."
    payload = execute_operation("sample-kit.discuss", {"question": "truncated"}, OperationCaller.session(user))
    turn_id = _turn_id(payload)

    result = _wait_turn(user, turn_id, lambda item: item.status in TERMINAL)

    assert (result.status, result.content, result.output_truncated) == ("completed", "A long answer.", True)
    docs = _cards(user)
    assert [(doc.plugin_id, doc.key, doc.title) for doc in docs] == [
        ("sample-kit", "answer", "answer (truncated)")
    ]
    content = execute_operation("plugin_document.get", {"document_id": docs[0].id}, OperationCaller.session(user))
    assert content.markdown == "A long answer."


def test_failed_save_marks_turn_failed_and_keeps_the_content(
    node: SimpleNamespace, model: dict[str, Any], new_user: Callable[[str], CurrentUser]
) -> None:
    user = new_user()
    model["content"] = "bad reply"
    payload = execute_operation("sample-kit.discuss", {"question": "plain"}, OperationCaller.session(user))
    turn_id = _turn_id(payload)

    result = _wait_turn(user, turn_id, lambda item: item.status in TERMINAL)

    assert result.status == "failed"
    assert result.error == "The plugin could not save the result."
    assert result.content == "bad reply"
    assert _cards(user) == []


def test_agent_cancel_stops_a_running_turn(
    node: SimpleNamespace, model: dict[str, Any], new_user: Callable[[str], CurrentUser]
) -> None:
    user = new_user()
    payload = execute_operation("sample-kit.discuss", {"question": "hold"}, OperationCaller.session(user))
    turn_id = _turn_id(payload)
    running = _wait_turn(user, turn_id, lambda item: item.status == "running" and _has_text(item))
    assert [item["event"] for item in running.events if item["event"]["type"] == "text"] == [
        {"type": "text", "delta": "A short answer."}
    ]

    cancelled = execute_operation("agent.cancel", {"turn_id": turn_id}, OperationCaller.session(user))

    assert (cancelled.turn_id, cancelled.status) == (turn_id, "stopped")
    result = _get(user, turn_id)
    assert result.status == "stopped"
    assert result.content == "A short answer."
    assert _cards(user) == []


def test_disabling_plugin_stops_only_that_users_turn(
    node: SimpleNamespace, model: dict[str, Any], new_user: Callable[[str], CurrentUser]
) -> None:
    first = new_user("first")
    second = new_user("second")
    first_payload = execute_operation("sample-kit.discuss", {"question": "hold"}, OperationCaller.session(first))
    second_payload = execute_operation("sample-kit.discuss", {"question": "gate"}, OperationCaller.session(second))
    first_turn = _turn_id(first_payload)
    second_turn = _turn_id(second_payload)
    _wait_turn(first, first_turn, lambda item: item.status == "running" and _has_text(item))
    _wait_turn(second, second_turn, lambda item: item.status == "running" and _has_text(item))

    execute_operation(
        "plugin.set_enabled", {"plugin_id": "sample-kit", "enabled": False}, OperationCaller.session(first)
    )

    assert _get(first, first_turn).status == "stopped"
    assert _get(second, second_turn).status == "running"
    node.release.write_text("go")
    second_result = _wait_turn(second, second_turn, lambda item: item.status in TERMINAL)
    assert second_result.status == "completed"
    assert second_result.content == "A short answer."
    assert _cards(first) == []
    docs = _cards(second)
    assert [(doc.plugin_id, doc.key, doc.title) for doc in docs] == [("sample-kit", "answer", "answer")]
