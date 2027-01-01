"""External Agent turns through the gateway and real in-process MCP."""

from __future__ import annotations

import shutil
import threading
import time
from dataclasses import replace
from pathlib import Path
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from app.agent_sessions import external, kinds, node_process, runtime, store
from app.agent_sessions.kinds import TurnPlan, TurnTool, provider_rejection
from app.auth.dependencies import current_user_for_id, get_current_user_id
from app.auth.local_mode import ensure_local_user
from app.core.config import settings
from app.document_parsing.task_service import TaskType, task_manager
from app.gateway import agent_provider, agent_server, protocols
from app.gateway.billing import CallAttribution
from app.kernel import operations as ops
from app.kernel.artifacts import get_artifact_store
from app.llm import agent_provider_registry
from app.llm.agent_provider_registry import AgentProvider, CatalogModel, ProviderCapabilities
from app.llm.daemon_client import AgentProviderError as DaemonProviderError
from app.main import app
from app.notes import note_store
from app.shared.user_paths import get_user_tasks_dir

PROVIDER_ID = "codex"
SOURCE = f"agent:{PROVIDER_ID}"
MODEL = "gpt-6"
TOOL_NAME = "read_current_document"
TOOL_OPERATION = "source.document_context"


class ExternalKind:
    name = "fake"

    def __init__(self):
        self.prepared = []
        self.saved = []
        self.user = None
        self.workspace = None
        self.scope = None

    def prepare(self, turn):
        self.prepared.append(turn.id)
        request = turn.request
        tools = []
        if request.get("tools"):
            scope = self.scope or {"kind": "html_note", "task_id": "missing", "file_name": "note.md"}
            tools = [
                TurnTool(
                    name=TOOL_NAME,
                    label="Read current document",
                    operation=TOOL_OPERATION,
                    bound={"resource_scope": scope},
                    empty_text="No matching content was found in the current document.",
                )
            ]
        return TurnPlan(
            system=request.get("system", "system"),
            messages=request.get("messages", [{"role": "user", "content": "hello"}]),
            endpoint_id=request.get("endpoint_id", SOURCE),
            model=request.get("model", MODEL),
            accepts_images=request.get("accepts_images", False),
            max_tokens=256,
            temperature=0.7,
            max_turns=4,
            max_tool_result_chars=request.get("max_tool_result_chars", 2000),
            max_context_chars=request.get("max_context_chars", 10000),
            attribution=CallAttribution("chat"),
            meta={"sources": ["a"]},
            effort=request.get("effort"),
            tools=tools,
            workspaces=frozenset({self.workspace}) if self.workspace else frozenset(),
            mode=request.get("mode"),
            session_id=request.get("session_id"),
            resume=request.get("resume"),
        )

    def failure(self, error):
        return provider_rejection(error)

    def finish(self, turn, plan, outcome, live):
        return outcome

    def save(self, tx, turn, outcome):
        self.saved.append(outcome)


class FakeDaemon:
    def __init__(self, stream_effects=None):
        self.stream_effects = list(stream_effects) if stream_effects is not None else []
        self.stream_calls = []
        self.tool_result_calls = []
        self.cancel_calls = []
        self.tool_result_received = threading.Event()

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return None

    def close(self):
        return None

    def stream(self, **kwargs):
        self.stream_calls.append(kwargs)
        if not self.stream_effects:
            item = []
        elif len(self.stream_effects) > 1:
            item = self.stream_effects.pop(0)
        else:
            item = self.stream_effects[0]
        if isinstance(item, BaseException):
            raise item
        for event in item:
            if isinstance(event, BaseException):
                raise event
            yield event

    def tool_result(self, run_id, call_id, content, *, is_error, provider=None):
        self.tool_result_calls.append(
            {
                "run_id": run_id,
                "call_id": call_id,
                "content": content,
                "is_error": is_error,
                "provider": provider,
            }
        )
        self.tool_result_received.set()
        return True

    def cancel(self, run_id, *, provider=None):
        self.cancel_calls.append(run_id)
        return {"run_id": run_id, "cancelled": True, "status": "cancelled"}


class ToolDaemon(FakeDaemon):
    def __init__(self, *, after="Answer", final_text="Answer", session=None, tool_arguments=None):
        super().__init__()
        self.after = after
        self.final_text = final_text
        self.session = session
        self.tool_arguments = tool_arguments or {"query": "原文"}

    def stream(self, **kwargs):
        self.stream_calls.append(kwargs)
        yield {"type": "text", "text": "Checking. "}
        yield {
            "type": "tool_call",
            "run_id": "run-1",
            "call_id": "call-1",
            "name": TOOL_NAME,
            "arguments": self.tool_arguments,
        }
        assert self.tool_result_received.wait(5.0), "the tool result was not posted"
        yield {"type": "text", "text": self.after}
        result = {
            "type": "result",
            "text": self.final_text,
            "usage": {
                "input_tokens": 4,
                "output_tokens": 2,
                "cache_read_tokens": 1,
                "cache_write_tokens": 1,
            },
        }
        if self.session is not None:
            result["session"] = self.session
        yield result


class HoldDaemon(FakeDaemon):
    def __init__(self):
        super().__init__()
        self.saw_cancel = False

    def stream(self, **kwargs):
        self.stream_calls.append(kwargs)
        yield {"type": "text", "text": "草稿"}
        event = kwargs.get("cancel_event")
        assert event is not None and event.wait(5.0)
        self.saw_cancel = True
        raise DaemonProviderError("cancelled", "Agent Provider run was cancelled.", provider=kwargs["provider"])


def _provider() -> AgentProvider:
    return AgentProvider(
        provider_id=PROVIDER_ID,
        label="Codex",
        description="",
        extends=PROVIDER_ID,
        enabled=True,
        available=True,
        unavailable_reason="",
        unavailable_code="",
        models=(CatalogModel(id=MODEL, label=MODEL),),
        modes=(),
        thinking_options=(),
        capabilities=ProviderCapabilities(
            images=True, structured_output="native", streaming=True, sessions=True
        ),
    )


@pytest.fixture
def kind(monkeypatch, self_hosted_edition):
    monkeypatch.setattr(runtime, "_drain_deadline", float("inf"))
    monkeypatch.setattr(runtime, "HEARTBEAT_SECONDS", 0.2)
    monkeypatch.setattr(runtime, "TURN_SECONDS", 600)
    monkeypatch.setattr(runtime, "RETRY_SECONDS", 4)
    provider = _provider()
    monkeypatch.setattr(
        agent_provider_registry,
        "get_agent_provider",
        lambda clerk_user_id, provider_id: provider if provider_id == PROVIDER_ID else None,
    )
    counts = {
        "acquire": 0,
        "prewarm": 0,
        "agent_env": 0,
        "stream_openai_chat": 0,
        "stream_openai_responses": 0,
        "openai_chat_complete": 0,
        "openai_responses_complete": 0,
    }

    def forbidden(name):
        def call(*args, **kwargs):
            counts[name] += 1
            raise AssertionError(f"{name} must not run for an external Agent source")

        return call

    monkeypatch.setattr(node_process, "acquire", forbidden("acquire"))
    monkeypatch.setattr(node_process, "prewarm", forbidden("prewarm"))
    monkeypatch.setattr(agent_server, "agent_env", forbidden("agent_env"))
    for name in (
        "stream_openai_chat",
        "stream_openai_responses",
        "openai_chat_complete",
        "openai_responses_complete",
    ):
        monkeypatch.setattr(protocols, name, forbidden(name))
    fake = ExternalKind()
    fake.user = ensure_local_user().clerk_user_id
    monkeypatch.setitem(app.dependency_overrides, get_current_user_id, lambda: fake.user)
    monkeypatch.setitem(kinds._kinds, fake.name, fake)
    yield fake
    runtime._shutdown()
    assert not runtime._owned
    assert all(value == 0 for value in counts.values()), counts
    with store.transaction() as tx:
        tx.execute("DELETE FROM agent_turns", {})


@pytest.fixture
def install_daemon(monkeypatch):
    def install(daemon):
        monkeypatch.setattr(agent_provider, "DaemonClient", lambda *args, **kwargs: daemon)
        return daemon

    return install


@pytest.fixture
def mcp(monkeypatch):
    calls = []
    with TestClient(app) as api:

        def post(url, headers, payload):
            calls.append({"url": url, "headers": headers, "payload": payload})
            return api.post("/api/mcp", headers=headers, json=payload)

        monkeypatch.setattr(external, "_post_mcp", post)
        yield calls


@pytest.fixture
def workspace(kind):
    user = current_user_for_id(kind.user)
    task_id = f"ext{uuid4().hex[:8]}"
    task_folder = Path(get_user_tasks_dir(user.username)) / task_id
    task_folder.mkdir(parents=True, exist_ok=True)
    note_store.save_note(user.username, task_id, "原文内容 alpha\n", source="import")
    task_manager.create_task(TaskType.NOTE, MODEL, "test", user.clerk_user_id, short_id=task_id)
    kind.workspace = f"users/{user.username}/tasks/{task_id}"
    kind.scope = {"kind": "html_note", "task_id": task_id, "file_name": "note.md"}
    yield kind.workspace
    task_manager.delete_tasks_by_folder(task_id, user.clerk_user_id)
    get_artifact_store().delete_workspaces([kind.workspace])
    shutil.rmtree(task_folder, ignore_errors=True)


def start(kind, request=None, key="t"):
    return store.start(
        turn_id=key,
        session_id=key,
        clerk_user_id=kind.user,
        conversation_id=None,
        kind=kind.name,
        provider="pi",
        request=request or {"model": MODEL},
        owner=runtime.owner_id(),
    )[0]


def wait_for(predicate):
    deadline = time.monotonic() + 6
    while not predicate():
        assert time.monotonic() < deadline
        time.sleep(0.01)


def capture_tokens(monkeypatch):
    issued = []
    original = runtime.access_tokens.issue_session_token

    def issue(*args, **kwargs):
        created = original(*args, **kwargs)
        issued.append(created.token)
        return created

    monkeypatch.setattr(runtime.access_tokens, "issue_session_token", issue)
    return issued


def test_text_tool_text_matches_pi_events_and_schema(kind, workspace, install_daemon, mcp, monkeypatch):
    issued = capture_tokens(monkeypatch)
    daemon = install_daemon(
        ToolDaemon(
            tool_arguments={
                "query": "原文",
                "resource_scope": {"kind": "html_note", "task_id": "wrong", "file_name": "note.md"},
            }
        )
    )
    turn = start(kind, {"model": MODEL, "tools": True})
    runtime.run_turn(turn.id, turn.owner)

    (saved,) = kind.saved
    assert saved.status == "completed" and saved.content == "Answer"
    assert saved.usage == {"prompt_tokens": 6, "completion_tokens": 2, "cost": 0.0}
    assert saved.steps[0] == {"kind": "note", "id": "note-1", "text": "Checking."}
    done = [step for step in saved.steps if step["kind"] == "tool"][-1]
    assert done["id"] == "call-1" and done["tool"] == TOOL_NAME and done["status"] == "done"
    assert done["query"] == "原文"
    assert done["found"]["count"] >= 1
    assert done["found"]["truncated"] is False

    events = [event for _, event in store.read_events(turn.id, 0)]
    assert [event["type"] for event in events] == ["meta", "text", "step", "step", "step", "text"]
    steps = [event["step"] for event in events if event["type"] == "step"]
    assert steps[0]["kind"] == "note"
    assert [step["status"] for step in steps[1:]] == ["running", "done"]
    assert steps[1]["query"] == "原文"
    assert steps[2]["found"] == done["found"]

    call = daemon.stream_calls[0]
    assert call["prompt"] == "hello"
    assert call["system_prompt"] == "system"
    assert call["session"] is None
    op = ops._registry[TOOL_OPERATION]
    (tool,) = call["tools"]
    assert tool["name"] == TOOL_NAME
    assert tool["description"] == op.description
    schema = tool["input_schema"]
    assert "resource_scope" not in schema.get("properties", {})
    assert "resource_scope" not in schema.get("required", [])
    assert "query" in schema.get("properties", {})
    assert "$defs" not in schema

    assert issued and runtime.access_tokens.verify(issued[0]) is None
    (tool_call,) = mcp
    assert tool_call["url"] == settings.AGENT_MCP_URL
    assert tool_call["headers"]["Authorization"] == f"Bearer {issued[0]}"
    assert tool_call["headers"]["MCP-Protocol-Version"] == "2025-06-18"
    assert tool_call["headers"]["Accept"] == "application/json, text/event-stream"
    assert tool_call["payload"]["method"] == "tools/call"
    params = tool_call["payload"]["params"]
    assert params["name"] == TOOL_OPERATION
    assert params["arguments"]["resource_scope"] == kind.scope
    assert params["arguments"]["query"] == "原文"

    (result,) = daemon.tool_result_calls
    assert result["is_error"] is False
    assert any("原文" in block.get("text", "") for block in result["content"] if block["type"] == "text")


def test_tool_error_emits_error_step_and_turn_continues(kind, workspace, install_daemon, mcp):
    kind.scope = {"kind": "html_note", "task_id": "missing-task", "file_name": "note.md"}
    daemon = install_daemon(ToolDaemon(after="Recovered", final_text="Recovered"))
    turn = start(kind, {"model": MODEL, "tools": True})
    runtime.run_turn(turn.id, turn.owner)

    (saved,) = kind.saved
    assert saved.status == "completed" and saved.content == "Recovered"
    failed = [step for step in saved.steps if step["kind"] == "tool" and step["status"] == "error"]
    assert failed and failed[0]["error"] == "Operation outside the token workspace"
    (result,) = daemon.tool_result_calls
    assert result["is_error"] is True
    assert result["content"] == [{"type": "text", "text": "Operation outside the token workspace"}]


def test_final_resets_streamed_text(kind, install_daemon):
    daemon = install_daemon(
        FakeDaemon(
            stream_effects=[
                [
                    {"type": "text", "text": "Let me check."},
                    {
                        "type": "result",
                        "text": "Final answer.",
                        "usage": {"input_tokens": 4, "output_tokens": 2},
                    },
                ]
            ]
        )
    )
    turn = start(kind)
    runtime.run_turn(turn.id, turn.owner)

    (saved,) = kind.saved
    assert saved.status == "completed" and saved.content == "Final answer."
    assert saved.usage == {"prompt_tokens": 4, "completion_tokens": 2, "cost": 0.0}
    events = [event for _, event in store.read_events(turn.id, 0)]
    assert [event["type"] for event in events] == ["meta", "text", "reset", "text"]
    assert events[1]["delta"] == "Let me check."
    assert events[3]["delta"] == "Final answer."
    assert daemon.stream_calls[0]["tools"] is None


def test_stop_terminates_external_agent_and_revokes_token(kind, workspace, install_daemon, monkeypatch):
    issued = capture_tokens(monkeypatch)
    daemon = install_daemon(HoldDaemon())
    terminated = []
    original = external.ExternalAgent.terminate

    def terminate(self):
        terminated.append(True)
        original(self)

    monkeypatch.setattr(external.ExternalAgent, "terminate", terminate)
    turn = start(kind, {"model": MODEL, "tools": True})
    runtime.dispatch_turn(turn)
    wait_for(lambda: any(event["type"] == "text" for _, event in store.read_events(turn.id, 0)))

    assert runtime.stop_turn(turn.id, kind.user).status == "stopped"
    wait_for(lambda: daemon.saw_cancel)
    wait_for(lambda: not runtime._owned)
    wait_for(lambda: runtime.access_tokens.verify(issued[0]) is None)

    assert terminated
    assert store.get(turn.id).status == "stopped"
    assert store.get(turn.id).result["content"] == "草稿"
    assert runtime.access_tokens.verify(issued[0]) is None


@pytest.mark.parametrize(
    "error",
    [
        DaemonProviderError(
            "provider_unavailable",
            "The Skiplec daemon is not running at http://daemon.test. "
            "Start it on the host with 'npm run -s skiplec -- daemon start'.",
            provider=PROVIDER_ID,
        ),
        DaemonProviderError(
            "not_signed_in", "Codex is not signed in. Run `codex login`.", provider=PROVIDER_ID
        ),
        DaemonProviderError(
            "provider_quota_exhausted",
            "Agent Provider 'codex' exhausted its quota.",
            provider=PROVIDER_ID,
        ),
        DaemonProviderError(
            "timeout",
            "Agent Provider 'codex' timed out: run timed out. Retry.",
            provider=PROVIDER_ID,
        ),
    ],
    ids=["offline", "not_signed_in", "quota", "timeout"],
)
def test_daemon_failures_keep_the_original_error(kind, install_daemon, error):
    daemon = install_daemon(FakeDaemon(stream_effects=[error]))
    turn = start(kind)
    runtime.run_turn(turn.id, turn.owner)

    (saved,) = kind.saved
    assert saved.status == "failed"
    assert saved.error == error.message
    assert len(daemon.stream_calls) == 1


def test_session_meta_and_unknown_usage(kind, install_daemon):
    daemon = install_daemon(
        FakeDaemon(
            stream_effects=[
                [
                    {
                        "type": "result",
                        "text": "Done",
                        "usage": {"input_tokens": 4},
                        "session": {"id": "chat-1", "harness_session_id": "harness-1"},
                    }
                ]
            ]
        )
    )
    turn = start(
        kind,
        {"model": MODEL, "session_id": "chat-1", "resume": "chat-0", "mode": "plan", "effort": "high"},
    )
    runtime.run_turn(turn.id, turn.owner)

    (saved,) = kind.saved
    assert saved.status == "completed" and saved.content == "Done"
    assert saved.meta["agent_session"] == {
        "source": SOURCE,
        "id": "chat-1",
        "harness_session_id": "harness-1",
    }
    assert saved.usage is None
    call = daemon.stream_calls[0]
    assert call["session"] == {"id": "chat-1", "resume": "chat-0"}
    assert call["mode"] == "plan"
    assert call["effort"] == "high"


def test_messages_fit_context_and_images_use_data_urls(kind, install_daemon):
    daemon = install_daemon(
        FakeDaemon(
            stream_effects=[
                [
                    {
                        "type": "result",
                        "text": "Seen",
                        "usage": {"input_tokens": 2, "output_tokens": 1},
                    }
                ]
            ]
        )
    )
    messages = [
        {"role": "user", "content": "old-1"},
        {"role": "assistant", "content": "old-2"},
        {
            "role": "user",
            "content": "now",
            "images": [{"data": "aGk=", "mime_type": "image/png"}],
        },
    ]
    turn = start(
        kind,
        {
            "model": MODEL,
            "messages": messages,
            "accepts_images": True,
            "max_context_chars": 15,
        },
    )
    runtime.run_turn(turn.id, turn.owner)

    assert kind.saved[0].status == "completed"
    call = daemon.stream_calls[0]
    assert "old-1" not in call["prompt"]
    assert "old-2" in call["prompt"]
    assert "now" in call["prompt"]
    assert call["system_prompt"] == "system"
    assert call["images"] == [{"media_type": "image/png", "data": "aGk="}]


@pytest.mark.parametrize(
    ("first_usage", "second_usage", "expected"),
    [
        (
            {"input_tokens": 3, "output_tokens": 2},
            {"input_tokens": 4, "output_tokens": 5},
            {"prompt_tokens": 7, "completion_tokens": 7, "cost": 0.0},
        ),
        ({"input_tokens": 3}, {"input_tokens": 4, "output_tokens": 5}, None),
        ({"input_tokens": 3, "output_tokens": 2}, {"input_tokens": 4}, None),
    ],
    ids=["both-known", "first-unknown", "second-unknown"],
)
def test_continuation_accumulates_usage_or_keeps_it_unknown(
    kind, install_daemon, monkeypatch, first_usage, second_usage, expected
):
    daemon = install_daemon(
        FakeDaemon(
            stream_effects=[
                [{"type": "result", "text": "first", "usage": first_usage}],
                [{"type": "result", "text": "second", "usage": second_usage}],
            ]
        )
    )
    finishes = []

    def finish(turn, plan, outcome, live):
        finishes.append(plan)
        if len(finishes) == 1:
            return replace(plan, context={"round": 2})
        return outcome

    monkeypatch.setattr(kind, "finish", finish)
    turn = start(kind)
    runtime.run_turn(turn.id, turn.owner)

    assert len(daemon.stream_calls) == 2
    (saved,) = kind.saved
    assert saved.status == "completed" and saved.content == "second"
    assert saved.usage == expected
