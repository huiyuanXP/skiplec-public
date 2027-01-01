# ruff: noqa: F811
"""The reference example plugin against its real package under plugins/example."""

from __future__ import annotations

import json
import os
import time
import uuid
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest
from sqlmodel import Session

from app.agent_sessions import node_process, runtime
from app.auth.access_tokens import verify
from app.core.config import settings
from app.core.db import engine
from app.core.db_models import TaskJob
from app.kernel import plugin_registry
from app.kernel.operations import OperationCaller, OperationError, execute_operation
from app.notes import trash
from app.plugin_host import host
from app.shared.path_helper import UniversalFileHandler
from app.shared.user_paths import resolve_user_task_folder
from tests.gateway.conftest import gateway_http  # noqa: F401
from tests.plugin_host.test_agents import (  # noqa: F401
    TERMINAL,
    _turn_id,
    _usage_rows,
    _wait_turn,
    model,
    new_user,
)

PLUGINS_DIR = Path(__file__).resolve().parents[3] / "plugins"

# Holds every turn until the test releases it, so the test can act as the Agent
# and call a tool while the turn is still running. The user message carries the
# whole note, so the script stores the request under a fixed capture name.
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
  fs.mkdirSync(CAPTURE, { recursive: true })
  fs.writeFileSync(path.join(CAPTURE, 'request.json'), JSON.stringify(payload))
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
    send({ event: 'text', delta: body.choices[0].message.content })
    const timer = setInterval(() => {
      if (fs.existsSync(RELEASE)) {
        clearInterval(timer)
        send({ event: 'result', stop_reason: 'stop' })
        process.exit(0)
      }
    }, 20)
  } catch (error) {
    send({ event: 'error', kind: 'runtime' })
    process.exit(1)
  }
})
"""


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
def example_host(monkeypatch: pytest.MonkeyPatch) -> Any:
    monkeypatch.setattr(settings, "PLUGINS_DIR", str(PLUGINS_DIR))
    host.start(monitor=False)
    try:
        info = plugin_registry.get_plugin("example")
        assert info is not None and info.status == "ready", info
        yield host
    finally:
        host.stop()


@pytest.fixture
def node(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    new_user: Any,
    example_host: Any,
    model: Any,
) -> Any:
    fixture = _write_node_script(tmp_path, monkeypatch)
    with runtime.lifespan():
        yield fixture
    assert not runtime._owned
    node_process.close_idle()


def _create_note(user: Any, task_id: str, content: str, file_name: str = "note.md") -> None:
    with Session(engine) as session:
        session.add(
            TaskJob(
                id=task_id,
                short_id=task_id,
                clerk_user_id=user.clerk_user_id,
                type="note",
                status="completed",
            )
        )
        session.commit()
    path = os.path.join(resolve_user_task_folder(user.username, task_id), file_name)
    assert UniversalFileHandler.write_file(path, content, require_s3_sync=True)


def _enable(user: Any) -> None:
    result = execute_operation(
        "plugin.set_enabled", {"plugin_id": "example", "enabled": True}, OperationCaller.session(user)
    )
    assert result.enabled is True


def _documents(user: Any, collection: str) -> list[Any]:
    listed = execute_operation("plugin_document.list", {"collection": collection}, OperationCaller.session(user))
    return listed.documents


def _content(user: Any, document_id: str) -> Any:
    return execute_operation("plugin_document.get", {"document_id": document_id}, OperationCaller.session(user))


def _assert_generated_key(key: str) -> None:
    assert len(key) == 32 and set(key) <= set("0123456789abcdef")


def _wait_capture(directory: Path, timeout: float = 15.0) -> dict[str, Any]:
    deadline = time.monotonic() + timeout
    while True:
        files = sorted(directory.glob("*.json")) if directory.exists() else []
        if files:
            try:
                return json.loads(files[0].read_text())
            except ValueError:
                pass
        assert time.monotonic() < deadline, "agent request was not captured"
        time.sleep(0.01)


def test_disabled_by_default_then_suggests_and_updates_linked_questions(
    example_host: Any, model: dict[str, Any], new_user: Any
) -> None:
    user = new_user()
    task_id = f"note-{uuid.uuid4().hex[:8]}"
    # A copied note keeps its own file name, which the panel passes along.
    file_name = "Forces (copy).md"
    _create_note(user, task_id, "# Forces\n\nA rhombus is a parallelogram with four equal sides.\n", file_name)
    payload = {"note_id": task_id, "note_title": "Forces", "note_file": file_name}

    assert plugin_registry.enabled(user.clerk_user_id, "example") is False
    with pytest.raises(OperationError) as blocked:
        execute_operation("example.suggest_questions", payload, OperationCaller.session(user))
    assert (blocked.value.status_code, blocked.value.code) == (403, "plugin_disabled")

    _enable(user)
    questions = ["Why is a rhombus a parallelogram?", "What do equal sides imply?"]
    model["content"] = json.dumps({"questions": questions})
    first = execute_operation("example.suggest_questions", payload, OperationCaller.session(user))

    request_text = "\n".join(message["content"] for call in model["calls"] for message in call["messages"])
    assert "A rhombus is a parallelogram with four equal sides." in request_text
    documents = _documents(user, "questions")
    assert len(documents) == 1
    document = documents[0]
    assert (first.id, first.version) == (document.id, 1)
    assert (document.plugin_id, document.collection, document.title, document.links) == (
        "example",
        "questions",
        "Forces",
        [f"note:{task_id}"],
    )
    _assert_generated_key(document.key)
    content = _content(user, document.id)
    assert content.markdown == "1. Why is a rhombus a parallelogram?\n2. What do equal sides imply?"
    assert content.data == {"questions": questions}
    assert _usage_rows(user) == [
        {"purpose": "example_questions", "plugin": "example", "status": "success", "model": "gpt-4o-mini"}
    ]
    listed = execute_operation("example.list_questions", {"note_id": task_id}, OperationCaller.session(user))
    assert [(item["collection"], item["key"]) for item in listed.model_dump()["documents"]] == [
        ("questions", document.key)
    ]

    updated = ["What distinguishes a rhombus from a rectangle?"]
    model["content"] = json.dumps({"questions": updated})
    second = execute_operation("example.suggest_questions", payload, OperationCaller.session(user))

    documents = _documents(user, "questions")
    assert len(documents) == 1
    assert (documents[0].id, documents[0].version) == (document.id, 2)
    assert (second.id, second.version) == (document.id, 2)
    content = _content(user, document.id)
    assert content.markdown == "1. What distinguishes a rhombus from a rectangle?"
    assert content.data == {"questions": updated}
    assert len(_usage_rows(user)) == 2


def test_ask_turn_reads_the_note_and_offers_list_questions(
    node: Any, model: dict[str, Any], new_user: Any
) -> None:
    user = new_user()
    task_id = f"note-{uuid.uuid4().hex[:8]}"
    _create_note(user, task_id, "# Forces\n\nThe net force changes momentum.\n")
    _enable(user)
    model["content"] = json.dumps({"questions": ["What changes momentum?"]})
    execute_operation(
        "example.suggest_questions",
        {"note_id": task_id, "note_title": "Forces"},
        OperationCaller.session(user),
    )
    question_document = _documents(user, "questions")[0]
    model["content"] = "A short answer."
    payload = execute_operation(
        "example.ask",
        {"note_id": task_id, "note_title": "Forces", "question": "What is a rhombus?"},
        OperationCaller.session(user),
    )
    turn_id = _turn_id(payload)

    capture = _wait_capture(node.capture)
    assert [(tool["name"], tool["label"], tool["operation"]) for tool in capture["tools"]] == [
        ("example_list_questions", "example.list_questions", "example.list_questions"),
    ]
    message = capture["messages"][-1]
    assert message["role"] == "user"
    assert "Forces" in message["content"]
    assert "The net force changes momentum." in message["content"]
    assert "What is a rhombus?" in message["content"]

    assert _wait_turn(user, turn_id, lambda item: item.status == "running").status == "running"
    caller = verify(capture["mcp"]["token"])
    assert caller is not None
    listed = execute_operation("example.list_questions", {"note_id": task_id}, caller)
    assert [(item["collection"], item["key"]) for item in listed.model_dump()["documents"]] == [
        ("questions", question_document.key)
    ]

    node.release.write_text("go")
    result = _wait_turn(user, turn_id, lambda item: item.status in TERMINAL)
    assert (result.status, result.content) == ("completed", "A short answer.")

    answers = _documents(user, "answers")
    assert len(answers) == 1
    answer = answers[0]
    assert (answer.plugin_id, answer.collection, answer.key, answer.title, answer.links) == (
        "example",
        "answers",
        turn_id,
        "What is a rhombus?",
        [f"note:{task_id}"],
    )
    assert _content(user, answer.id).markdown == "A short answer."
    assert sorted(row["purpose"] for row in _usage_rows(user)) == ["example_answers", "example_questions"]


def test_empty_note_rejects_suggest_and_ask_without_calling_the_model(
    example_host: Any, model: dict[str, Any], new_user: Any
) -> None:
    user = new_user()
    task_id = f"note-{uuid.uuid4().hex[:8]}"
    _create_note(user, task_id, " \n\t\n")
    _enable(user)

    with pytest.raises(OperationError) as suggest:
        execute_operation(
            "example.suggest_questions",
            {"note_id": task_id, "note_title": "Blank"},
            OperationCaller.session(user),
        )
    assert (suggest.value.status_code, suggest.value.code) == (502, "plugin_error")
    assert suggest.value.detail == "This note has no text yet"

    with pytest.raises(OperationError) as ask:
        execute_operation(
            "example.ask",
            {"note_id": task_id, "note_title": "Blank", "question": "What is here?"},
            OperationCaller.session(user),
        )
    assert (ask.value.status_code, ask.value.code) == (502, "plugin_error")
    assert ask.value.detail == "This note has no text yet"
    assert model["calls"] == []


def test_suggest_rejects_another_users_note_without_calling_the_model(
    example_host: Any, model: dict[str, Any], new_user: Any
) -> None:
    owner = new_user("owner")
    other = new_user("other")
    task_id = f"note-{uuid.uuid4().hex[:8]}"
    _create_note(owner, task_id, "# Private\n\nOnly the owner reads this.\n")
    _enable(other)

    with pytest.raises(OperationError) as failed:
        execute_operation(
            "example.suggest_questions",
            {"note_id": task_id, "note_title": "Private"},
            OperationCaller.session(other),
        )

    assert (failed.value.status_code, failed.value.code) == (502, "plugin_error")
    assert failed.value.detail == "Current document not found"
    assert model["calls"] == []
    assert _documents(other, "questions") == []
    assert _documents(owner, "questions") == []


def test_documents_stay_readable_after_the_plugin_stops(
    example_host: Any, model: dict[str, Any], new_user: Any
) -> None:
    user = new_user()
    task_id = f"note-{uuid.uuid4().hex[:8]}"
    _create_note(user, task_id, "# Forces\n\nFriction opposes motion.\n")
    _enable(user)
    model["content"] = json.dumps({"questions": ["Why does friction oppose motion?"]})
    execute_operation(
        "example.suggest_questions",
        {"note_id": task_id, "note_title": "Forces"},
        OperationCaller.session(user),
    )
    document = _documents(user, "questions")[0]

    example_host.stop()

    content = _content(user, document.id)
    assert (content.markdown, content.data) == (
        "1. Why does friction oppose motion?",
        {"questions": ["Why does friction oppose motion?"]},
    )
    exported = execute_operation(
        "plugin_document.export",
        {"document_id": document.id, "format": "markdown"},
        OperationCaller.session(user),
    )
    assert (exported.file_name, exported.content) == ("Forces.md", "1. Why does friction oppose motion?")
    with pytest.raises(OperationError) as gone:
        execute_operation("example.list_questions", {"note_id": task_id}, OperationCaller.session(user))
    assert (gone.value.status_code, gone.value.code) == (404, "unknown_operation")


def test_running_turn_reads_question_text_and_prompt_names_the_note_id(
    node: Any, model: dict[str, Any], new_user: Any
) -> None:
    user = new_user()
    task_id = f"note-{uuid.uuid4().hex[:8]}"
    _create_note(user, task_id, "# Forces\n\nThe net force changes momentum.\n")
    _enable(user)
    model["content"] = json.dumps({"questions": ["What changes momentum?"]})
    execute_operation(
        "example.suggest_questions",
        {"note_id": task_id, "note_title": "Forces"},
        OperationCaller.session(user),
    )
    model["content"] = "A short answer."
    payload = execute_operation(
        "example.ask",
        {"note_id": task_id, "note_title": "Forces", "question": "Check my saved questions."},
        OperationCaller.session(user),
    )
    turn_id = _turn_id(payload)

    capture = _wait_capture(node.capture)
    message = capture["messages"][-1]
    assert message["role"] == "user"
    assert f"Note ID: {task_id}" in message["content"]

    assert _wait_turn(user, turn_id, lambda item: item.status == "running").status == "running"
    caller = verify(capture["mcp"]["token"])
    listed = execute_operation("example.list_questions", {"note_id": task_id}, caller)
    documents = listed.model_dump()["documents"]
    assert [(item["collection"], item["markdown"]) for item in documents] == [
        ("questions", "1. What changes momentum?")
    ]

    node.release.write_text("go")
    assert _wait_turn(user, turn_id, lambda item: item.status in TERMINAL).status == "completed"


def test_long_note_is_read_whole_for_questions_and_ask(node: Any, model: dict[str, Any], new_user: Any) -> None:
    user = new_user()
    task_id = f"note-{uuid.uuid4().hex[:8]}"
    tail = "The final sentence names the hidden invariant."
    _create_note(user, task_id, "# Long\n\n" + "A paragraph about momentum and energy. " * 700 + tail + "\n")
    _enable(user)

    model["content"] = json.dumps({"questions": ["What is the invariant?"]})
    execute_operation(
        "example.suggest_questions",
        {"note_id": task_id, "note_title": "Long"},
        OperationCaller.session(user),
    )
    suggest_text = "\n".join(message["content"] for message in model["calls"][-1]["messages"])
    assert tail in suggest_text

    model["content"] = "The invariant is momentum."
    payload = execute_operation(
        "example.ask",
        {"note_id": task_id, "note_title": "Long", "question": "Which invariant is hidden?"},
        OperationCaller.session(user),
    )
    turn_id = _turn_id(payload)
    capture = _wait_capture(node.capture)
    assert tail in capture["messages"][-1]["content"]

    assert _wait_turn(user, turn_id, lambda item: item.status == "running").status == "running"
    node.release.write_text("go")
    assert _wait_turn(user, turn_id, lambda item: item.status in TERMINAL).status == "completed"


def test_suggest_after_delete_starts_a_new_document_and_old_question_restores(
    example_host: Any, model: dict[str, Any], new_user: Any
) -> None:
    user = new_user()
    task_id = f"note-{uuid.uuid4().hex[:8]}"
    _create_note(user, task_id, "# Forces\n\nA rhombus is a parallelogram.\n")
    _enable(user)
    payload = {"note_id": task_id, "note_title": "Forces"}

    model["content"] = json.dumps({"questions": ["Why is a rhombus a parallelogram?"]})
    execute_operation("example.suggest_questions", payload, OperationCaller.session(user))
    old = _documents(user, "questions")[0]
    execute_operation("plugin_document.delete", {"document_id": old.id}, OperationCaller.session(user))
    assert _documents(user, "questions") == []

    model["content"] = json.dumps({"questions": ["What do equal sides imply?"]})
    fresh = execute_operation("example.suggest_questions", payload, OperationCaller.session(user))
    assert len(model["calls"]) == 2
    documents = _documents(user, "questions")
    assert len(documents) == 1
    new = documents[0]
    _assert_generated_key(new.key)
    assert new.id != old.id and new.key != old.key
    assert (fresh.id, fresh.version) == (new.id, 1)

    model["content"] = json.dumps({"questions": ["What is a rectangle?"]})
    updated = execute_operation("example.suggest_questions", payload, OperationCaller.session(user))
    assert (updated.id, updated.version) == (new.id, 2)
    assert _content(user, new.id).markdown == "1. What is a rectangle?"
    assert len(model["calls"]) == 3

    assert trash.restore(user, "plugin_document", old.id) is True
    assert _content(user, old.id).markdown == "1. Why is a rhombus a parallelogram?"


def test_long_question_answer_keeps_full_question_and_bounded_title(
    node: Any, model: dict[str, Any], new_user: Any
) -> None:
    user = new_user()
    task_id = f"note-{uuid.uuid4().hex[:8]}"
    _create_note(user, task_id, "# Forces\n\nThe net force changes momentum.\n")
    _enable(user)
    question = "Explain why " + "the net force changes momentum " * 12 + "in this system?"
    assert len(question) > 300
    model["content"] = "A short answer."
    payload = execute_operation(
        "example.ask",
        {"note_id": task_id, "note_title": "Forces", "question": question},
        OperationCaller.session(user),
    )
    turn_id = _turn_id(payload)
    _wait_capture(node.capture)
    assert _wait_turn(user, turn_id, lambda item: item.status == "running").status == "running"
    node.release.write_text("go")
    result = _wait_turn(user, turn_id, lambda item: item.status in TERMINAL)
    assert (result.status, result.content) == ("completed", "A short answer.")

    answer = _documents(user, "answers")[0]
    assert answer.title == question[:255] + "…"
    assert len(answer.title) == 256
    quoted = "\n".join(f"> {line}" for line in question.splitlines())
    assert _content(user, answer.id).markdown == f"{quoted}\n\nA short answer."
