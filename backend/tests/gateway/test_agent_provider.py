"""Gateway agent protocol: routing, payloads, streaming, failures, cancellation and waiting."""

from __future__ import annotations

import threading
import time

import pytest

from app.document_parsing.task_service import TaskStatus, TaskType, task_manager
from app.gateway import agent_provider, core, endpoints, protocols
from app.gateway.billing import CallAttribution
from app.gateway.capabilities import Capability
from app.gateway.core import prepare_chat_from_config
from app.gateway.endpoints import GatewayEndpoint
from app.gateway.errors import AgentProviderError, GatewayError, GatewayRequestError
from app.llm import agent_provider_registry
from app.llm.agent_provider_registry import AgentProvider, CatalogModel, ProviderCapabilities
from app.llm.daemon_client import AgentProviderError as DaemonAgentProviderError
from app.llm.endpoint_config_service import (
    DispatchSelectionError,
    EndpointRuntimeConfig,
    get_endpoint_config,
    resolve_endpoint_for_dispatch,
    resolve_endpoint_for_user,
)
from tests.conftest import UNIFIED_TEST_USER_CLERK_ID

pytestmark = pytest.mark.usefixtures("unmetered")


class HttpRecorder:
    def __init__(self) -> None:
        self.calls: list[str] = []

    def fail(self, name: str):
        def _record(*args, **kwargs):
            self.calls.append(name)
            raise AssertionError(f"HTTP model protocol {name} must not run for an agent source")

        return _record


@pytest.fixture
def http_protocols(monkeypatch):
    recorder = HttpRecorder()
    for name in (
        "openai_chat_complete",
        "openai_responses_complete",
        "stream_openai_chat",
        "stream_openai_responses",
    ):
        monkeypatch.setattr(protocols, name, recorder.fail(name))
    return recorder


def _provider(
    provider_id: str = "codex",
    *,
    label: str | None = None,
    models: tuple[str, ...] = ("gpt-6",),
    hidden: tuple[str, ...] = (),
    images: bool = True,
    sessions: bool = True,
    enabled: bool = True,
    available: bool = True,
    unavailable_code: str = "",
    unavailable_reason: str = "",
) -> AgentProvider:
    return AgentProvider(
        provider_id=provider_id,
        label=label or {"codex": "Codex", "claude": "Claude Code"}.get(provider_id, provider_id),
        description="",
        extends=provider_id,
        enabled=enabled,
        available=available,
        unavailable_reason=unavailable_reason,
        unavailable_code=unavailable_code,
        models=tuple(CatalogModel(id=model, label=model, hidden=model in hidden) for model in models),
        modes=(),
        thinking_options=(),
        capabilities=ProviderCapabilities(
            images=images, structured_output="native", streaming=True, sessions=sessions
        ),
    )


def _config(provider: AgentProvider | None = None, *, model: str = "gpt-6") -> EndpointRuntimeConfig:
    provider = provider or _provider()
    return EndpointRuntimeConfig(
        endpoint_id=f"agent:{provider.provider_id}",
        display_name=provider.label,
        driver="agent_daemon",
        base_url="",
        models_url="",
        api_key="",
        default_model=model,
        model_ids=[item.id for item in provider.models if not item.hidden],
        is_active=False,
        agent=provider,
    )


def _prepared(
    provider: AgentProvider | None = None,
    *,
    model: str = "gpt-6",
    capability: Capability = Capability.CHAT,
    task_id: str | None = None,
):
    provider = provider or _provider()
    return prepare_chat_from_config(
        "clerk_test",
        _config(provider, model=model),
        model,
        capability,
        attribution=CallAttribution("chat", task_id=task_id),
    )


class FakeDaemon:
    def __init__(
        self,
        *,
        run_effects: list | None = None,
        stream_effects: list | None = None,
        status_effects: list | None = None,
        tool_result_effects: list | None = None,
        cancel_aware: bool = False,
    ) -> None:
        self.run_effects = list(run_effects) if run_effects is not None else None
        self.stream_effects = list(stream_effects) if stream_effects is not None else None
        self.status_effects = list(status_effects) if status_effects is not None else None
        self.tool_result_effects = list(tool_result_effects) if tool_result_effects is not None else None
        self.cancel_aware = cancel_aware
        self.run_calls: list[dict] = []
        self.stream_calls: list[dict] = []
        self.status_calls: list[str] = []
        self.tool_result_calls: list[dict] = []
        self.cancel_calls: list[str] = []
        self.tool_result_received = threading.Event()
        self.closed = False

    def __enter__(self) -> FakeDaemon:
        return self

    def __exit__(self, *_: object) -> None:
        self.closed = True

    def close(self) -> None:
        self.closed = True

    def run(self, **kwargs):
        self.run_calls.append(kwargs)
        if self.cancel_aware:
            event = kwargs.get("cancel_event")
            if event is not None and event.wait(2.0):
                raise DaemonAgentProviderError(
                    "cancelled", "Agent Provider run was cancelled.", provider=kwargs["provider"]
                )
        if self.run_effects is not None:
            item = self.run_effects.pop(0) if len(self.run_effects) > 1 else self.run_effects[0]
            if isinstance(item, BaseException):
                raise item
            return item
        return {"text": "ok", "usage": {"input_tokens": 1, "output_tokens": 1}}

    def stream(self, **kwargs):
        self.stream_calls.append(kwargs)
        if self.cancel_aware:
            event = kwargs.get("cancel_event")
            if event is not None and event.wait(2.0):
                raise DaemonAgentProviderError(
                    "cancelled", "Agent Provider run was cancelled.", provider=kwargs["provider"]
                )
        if self.stream_effects is not None:
            item = self.stream_effects.pop(0) if len(self.stream_effects) > 1 else self.stream_effects[0]
        else:
            item = []
        if isinstance(item, BaseException):
            raise item
        for event in item:
            if isinstance(event, BaseException):
                raise event
            yield event

    def status(self, run_id, **kwargs):
        self.status_calls.append(run_id)
        if self.status_effects is not None:
            item = self.status_effects.pop(0) if len(self.status_effects) > 1 else self.status_effects[0]
            if isinstance(item, BaseException):
                raise item
            return item
        return {"status": "completed", "result": {"text": "ok", "usage": {"input_tokens": 1, "output_tokens": 1}}}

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
        if self.tool_result_effects is not None:
            item = (
                self.tool_result_effects.pop(0)
                if len(self.tool_result_effects) > 1
                else self.tool_result_effects[0]
            )
            if isinstance(item, BaseException):
                raise item
            return item
        return True

    def cancel(self, run_id, *, provider=None):
        self.cancel_calls.append(run_id)
        return {"run_id": run_id, "cancelled": True, "status": "cancelled"}


def _install(monkeypatch, daemon: FakeDaemon) -> FakeDaemon:
    monkeypatch.setattr(agent_provider, "DaemonClient", lambda *args, **kwargs: daemon)
    return daemon


def test_complete_returns_openai_shape_text_and_usage(monkeypatch, http_protocols):
    daemon = _install(
        monkeypatch,
        FakeDaemon(
            run_effects=[
                {
                    "text": "hello",
                    "usage": {
                        "input_tokens": 10,
                        "output_tokens": 5,
                        "cache_read_tokens": 2,
                        "cache_write_tokens": None,
                        "total_tokens": 17,
                    },
                }
            ]
        ),
    )
    prepared = _prepared()
    assert prepared.attribution.provider == "codex"

    payload = prepared.complete(
        [
            {"role": "system", "content": "rules"},
            {"role": "user", "content": "hi"},
            {"role": "assistant", "content": "prev"},
            {"role": "user", "content": "again"},
        ]
    )

    assert payload["choices"][0]["message"]["content"] == "hello"
    assert payload["choices"][0]["finish_reason"] == "stop"
    assert payload["usage"] == {
        "input_tokens": 10,
        "output_tokens": 5,
        "cache_read_input_tokens": 2,
        "total_tokens": 17,
        "call_id": payload["call_id"],
    }
    assert daemon.run_calls[0]["provider"] == "codex"
    assert daemon.run_calls[0]["model"] == "gpt-6"
    assert daemon.run_calls[0]["system_prompt"] == "rules"
    assert daemon.run_calls[0]["prompt"] == "hi\n\nPrevious reply:\nprev\n\nagain"
    assert http_protocols.calls == []


def test_complete_empty_reply_and_unknown_usage(monkeypatch, http_protocols):
    _install(
        monkeypatch,
        FakeDaemon(
            run_effects=[
                {"text": "", "usage": {"input_tokens": None, "output_tokens": None, "total_tokens": None}}
            ]
        ),
    )

    payload = _prepared().complete([{"role": "user", "content": "hi"}])

    assert payload["choices"][0]["message"]["content"] == ""
    assert payload["usage"] == {"call_id": payload["call_id"]}


def test_complete_sends_structured_schema_and_effort(monkeypatch, http_protocols):
    daemon = _install(
        monkeypatch,
        FakeDaemon(run_effects=[{"text": "raw", "structured_output": {"answer": 7}, "usage": {}}]),
    )
    schema = {"type": "object", "properties": {"answer": {"type": "integer"}}}

    payload = _prepared().complete(
        [{"role": "user", "content": "hi"}],
        extra={
            "response_format": {"type": "json_schema", "json_schema": {"name": "x", "schema": schema}},
            "reasoning_effort": "high",
            "temperature": 0.1,
            "max_tokens": 12,
        },
    )

    assert payload["choices"][0]["message"]["content"] == '{"answer": 7}'
    assert daemon.run_calls[0]["output_schema"] == schema
    assert daemon.run_calls[0]["effort"] == "high"
    assert http_protocols.calls == []


def test_complete_sends_images_as_base64_in_place_markers(monkeypatch, http_protocols):
    daemon = _install(
        monkeypatch, FakeDaemon(run_effects=[{"text": "seen", "usage": {"input_tokens": 1}}])
    )
    prepared = _prepared(capability=Capability.VISION)

    prepared.complete(
        [
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": "what is shown?"},
                    {"type": "image_url", "image_url": {"url": "data:image/png;base64,aGk="}},
                    {"type": "input_image", "image_url": "data:image/jpeg;base64,aGU="},
                ],
            }
        ]
    )

    call = daemon.run_calls[0]
    assert call["images"] == [
        {"media_type": "image/png", "data": "aGk="},
        {"media_type": "image/jpeg", "data": "aGU="},
    ]
    assert call["prompt"] == "what is shown?\n[image 1]\n[image 2]"
    assert http_protocols.calls == []


@pytest.mark.parametrize(
    "url",
    ["https://example.com/picture.png", "data:image/svg+xml;base64,aGk=", "data:image/png;base64,@@@@"],
)
def test_complete_rejects_non_data_url_or_invalid_images(monkeypatch, http_protocols, url):
    daemon = _install(monkeypatch, FakeDaemon())
    prepared = _prepared(capability=Capability.VISION)

    with pytest.raises(AgentProviderError) as exc:
        prepared.complete(
            [
                {
                    "role": "user",
                    "content": [{"type": "image_url", "image_url": {"url": url}}],
                }
            ]
        )

    assert exc.value.code == "capability_unsupported"
    assert exc.value.status_code == 422
    assert daemon.run_calls == []
    assert http_protocols.calls == []


def test_vision_is_rejected_when_provider_declares_no_images(http_protocols):
    provider = _provider(images=False)
    with pytest.raises(AgentProviderError) as exc:
        _prepared(provider, capability=Capability.VISION)
    assert exc.value.code == "capability_unsupported"
    assert "does not accept images" in exc.value.message
    assert "Pi model" in exc.value.message
    assert http_protocols.calls == []


def test_stream_emits_text_usage_and_done(monkeypatch, http_protocols):
    daemon = _install(
        monkeypatch,
        FakeDaemon(
            stream_effects=[
                [
                    {"type": "text", "text": "Hi"},
                    {"type": "text", "text": " there"},
                    {
                        "type": "result",
                        "text": "Hi there",
                        "usage": {"input_tokens": 3, "output_tokens": 2},
                    },
                ]
            ]
        ),
    )

    events = list(_prepared().stream([{"role": "user", "content": "hi"}], preview=True))

    assert [event["type"] for event in events] == ["text", "text", "usage", "done"]
    assert "".join(event.get("text", "") for event in events) == "Hi there"
    assert events[2]["usage"]["input_tokens"] == 3
    assert events[2]["usage"]["output_tokens"] == 2
    assert events[3]["call_id"]
    assert "amount" in events[3]
    assert daemon.stream_calls[0]["images"] is None
    assert http_protocols.calls == []


def test_stream_reports_structured_reply_text_when_no_delta_arrived(monkeypatch, http_protocols):
    _install(
        monkeypatch,
        FakeDaemon(
            stream_effects=[
                [{"type": "result", "text": "", "structured_output": {"ok": True}, "usage": {"input_tokens": 2}}]
            ]
        ),
    )

    events = list(_prepared().stream([{"role": "user", "content": "hi"}]))

    assert events[0] == {"type": "text", "text": '{"ok": true}'}
    assert events[-1]["type"] == "done"


def test_stream_marks_the_final_answer_when_process_text_differs(monkeypatch, http_protocols):
    _install(
        monkeypatch,
        FakeDaemon(
            stream_effects=[
                [
                    {"type": "text", "text": "Let me check the source."},
                    {
                        "type": "result",
                        "text": "Final answer.",
                        "usage": {"input_tokens": 4, "output_tokens": 2},
                    },
                ]
            ]
        ),
    )

    events = list(_prepared().stream([{"role": "user", "content": "hi"}], preview=True))

    assert [event["type"] for event in events] == ["text", "final", "usage", "done"]
    assert events[0] == {"type": "text", "text": "Let me check the source."}
    assert events[1] == {"type": "final", "text": "Final answer."}


def test_stream_without_preview_emits_only_the_final_answer(monkeypatch, http_protocols):
    _install(
        monkeypatch,
        FakeDaemon(
            stream_effects=[
                [
                    {"type": "text", "text": "Let me check the source."},
                    {
                        "type": "result",
                        "text": "Final answer.",
                        "usage": {"input_tokens": 4, "output_tokens": 2},
                    },
                ]
            ]
        ),
    )

    events = list(_prepared().stream([{"role": "user", "content": "hi"}]))

    assert [event["type"] for event in events] == ["text", "usage", "done"]
    assert events[0] == {"type": "text", "text": "Final answer."}


def test_stream_prefers_structured_output_over_process_text(monkeypatch, http_protocols):
    _install(
        monkeypatch,
        FakeDaemon(
            stream_effects=[
                [
                    {"type": "text", "text": "thinking"},
                    {"type": "result", "text": "raw", "structured_output": {"answer": 7}, "usage": {}},
                ]
            ]
        ),
    )

    events = list(_prepared().stream([{"role": "user", "content": "hi"}], preview=True))

    assert events[0] == {"type": "text", "text": "thinking"}
    assert events[1] == {"type": "final", "text": '{"answer": 7}'}


def test_stream_emits_the_result_text_when_only_a_result_arrives(monkeypatch, http_protocols):
    _install(
        monkeypatch,
        FakeDaemon(
            stream_effects=[
                [{"type": "result", "text": "Only final answer.", "usage": {"input_tokens": 3}}]
            ]
        ),
    )

    events = list(_prepared().stream([{"role": "user", "content": "hi"}]))

    assert [event["type"] for event in events] == ["text", "usage", "done"]
    assert events[0] == {"type": "text", "text": "Only final answer."}


def test_stream_does_not_repeat_a_reply_that_only_differs_in_surrounding_whitespace(monkeypatch, http_protocols):
    _install(
        monkeypatch,
        FakeDaemon(
            stream_effects=[
                [
                    {"type": "text", "text": "Answer"},
                    {"type": "result", "text": " Answer\n", "usage": {"input_tokens": 3}},
                ]
            ]
        ),
    )

    events = list(_prepared().stream([{"role": "user", "content": "hi"}], preview=True))

    assert [event["type"] for event in events] == ["text", "usage", "done"]
    assert events[0] == {"type": "text", "text": "Answer"}


def test_tools_are_rejected_before_calling_the_daemon(monkeypatch, http_protocols):
    daemon = _install(monkeypatch, FakeDaemon())
    prepared = _prepared()
    tools = [{"type": "function", "function": {"name": "search", "parameters": {}}}]

    with pytest.raises(AgentProviderError) as exc:
        prepared.complete([{"role": "user", "content": "hi"}], tools=tools)
    assert exc.value.code == "capability_unsupported"
    assert exc.value.status_code == 422
    assert "this step runs in Skiplec's built-in agent" in exc.value.message

    with pytest.raises(AgentProviderError) as stream_exc:
        list(prepared.stream([{"role": "user", "content": "hi"}], tools=tools))
    assert stream_exc.value.code == "capability_unsupported"
    assert daemon.run_calls == []
    assert daemon.stream_calls == []
    assert http_protocols.calls == []


@pytest.mark.parametrize(
    ("error", "code", "status"),
    [
        (
            DaemonAgentProviderError(
                "provider_unavailable",
                "The Skiplec daemon is not running at http://daemon.test. Start it on the host with 'npm run -s skiplec -- daemon start'.",
                provider="codex",
            ),
            "provider_unavailable",
            503,
        ),
        (
            DaemonAgentProviderError("not_signed_in", "Codex is not signed in. Run `codex login`.", provider="codex"),
            "not_signed_in",
            503,
        ),
        (
            DaemonAgentProviderError(
                "provider_quota_exhausted", "Agent Provider 'codex' exhausted its quota.", provider="codex"
            ),
            "provider_quota_exhausted",
            429,
        ),
        (
            DaemonAgentProviderError(
                "timeout", "Agent Provider 'codex' timed out: run timed out. Retry.", provider="codex"
            ),
            "timeout",
            504,
        ),
    ],
)
def test_failures_propagate_without_falling_back(monkeypatch, http_protocols, error, code, status):
    daemon = _install(monkeypatch, FakeDaemon(run_effects=[error]))

    with pytest.raises(AgentProviderError) as exc:
        _prepared().complete([{"role": "user", "content": "hi"}])

    assert exc.value.code == code
    assert exc.value.status_code == status
    assert str(exc.value) == error.message
    assert len(daemon.run_calls) == 1
    assert http_protocols.calls == []


def test_stream_failure_propagates_without_falling_back(monkeypatch, http_protocols):
    error = DaemonAgentProviderError(
        "provider_unavailable", "The Skiplec daemon is not running at http://daemon.test.", provider="codex"
    )
    daemon = _install(monkeypatch, FakeDaemon(stream_effects=[error]))

    with pytest.raises(GatewayError) as exc:
        list(_prepared().stream([{"role": "user", "content": "hi"}]))

    assert isinstance(exc.value, AgentProviderError)
    assert exc.value.code == "provider_unavailable"
    assert exc.value.status_code == 503
    assert len(daemon.stream_calls) == 1
    assert http_protocols.calls == []


def test_cancel_event_set_before_start_skips_the_daemon(monkeypatch, http_protocols):
    daemon = _install(monkeypatch, FakeDaemon())
    cancel_event = threading.Event()
    cancel_event.set()

    with pytest.raises(AgentProviderError) as exc:
        _prepared().complete([{"role": "user", "content": "hi"}], cancel_event=cancel_event)

    assert exc.value.code == "cancelled"
    assert exc.value.status_code == 499
    assert daemon.run_calls == []
    assert http_protocols.calls == []


@pytest.mark.parametrize("task_id", [None, "document-without-task"])
def test_cancel_event_mid_run_reaches_the_daemon(monkeypatch, http_protocols, task_id):
    daemon = _install(monkeypatch, FakeDaemon(cancel_aware=True))
    cancel_event = threading.Event()
    results: list[BaseException] = []

    def run_call() -> None:
        try:
            _prepared(task_id=task_id).complete([{"role": "user", "content": "hi"}], cancel_event=cancel_event)
        except BaseException as exc:  # noqa: BLE001
            results.append(exc)

    thread = threading.Thread(target=run_call)
    thread.start()
    deadline = time.monotonic() + 2.0
    while not daemon.run_calls and time.monotonic() < deadline:
        time.sleep(0.01)
    assert daemon.run_calls and not daemon.run_calls[0]["cancel_event"].is_set()
    cancel_event.set()
    thread.join(timeout=3.0)

    assert not thread.is_alive()
    assert results and isinstance(results[0], AgentProviderError)
    assert results[0].code == "cancelled"
    assert daemon.run_calls[0]["cancel_event"].is_set()
    assert http_protocols.calls == []


@pytest.fixture
def agent_task():
    folder = "agent-call"
    task = task_manager.create_task(
        TaskType.NOTE_GENERATION, "gpt-6", "lecture", UNIFIED_TEST_USER_CLERK_ID, short_id=folder
    )
    yield task
    task_manager.delete_tasks_by_folder(folder, task.clerk_user_id)


def test_task_stop_state_cancels_the_run(monkeypatch, http_protocols, agent_task):
    _install(monkeypatch, FakeDaemon(cancel_aware=True))
    task_manager.update_task_status(agent_task.id, TaskStatus.CANCELLED)

    with pytest.raises(AgentProviderError) as exc:
        _prepared(task_id=agent_task.id).complete([{"role": "user", "content": "hi"}])

    assert exc.value.code == "cancelled"
    assert http_protocols.calls == []


def test_deleting_task_during_run_cancels_the_daemon(monkeypatch, agent_task):
    monkeypatch.setattr(agent_provider, "_TASK_POLL_INTERVAL_SECONDS", 0.05)

    class DeletingDaemon(FakeDaemon):
        def run(self, **kwargs):
            assert not kwargs["cancel_event"].is_set()
            assert task_manager.delete_tasks_by_folder(agent_task.short_id, agent_task.clerk_user_id) == 1
            return super().run(**kwargs)

    daemon = _install(monkeypatch, DeletingDaemon(cancel_aware=True))
    with pytest.raises(AgentProviderError) as exc:
        _prepared(task_id=agent_task.id).complete([{"role": "user", "content": "hi"}])

    assert exc.value.code == "cancelled"
    assert daemon.run_calls[0]["cancel_event"].is_set()


def test_concurrency_limit_waits_then_succeeds(monkeypatch, http_protocols):
    assert agent_provider._CONCURRENCY_RETRY_INITIAL_SECONDS == 1.0
    assert agent_provider._CONCURRENCY_RETRY_MAX_SECONDS == 5.0
    monkeypatch.setattr(agent_provider, "_CONCURRENCY_RETRY_INITIAL_SECONDS", 0.05)
    monkeypatch.setattr(agent_provider, "_CONCURRENCY_RETRY_MAX_SECONDS", 0.05)
    daemon = _install(
        monkeypatch,
        FakeDaemon(
            run_effects=[
                DaemonAgentProviderError("concurrency_limit", "busy", provider="codex", http_status=503),
                {"text": "after wait", "usage": {"input_tokens": 1}},
            ]
        ),
    )

    payload = _prepared().complete([{"role": "user", "content": "hi"}])

    assert payload["choices"][0]["message"]["content"] == "after wait"
    assert len(daemon.run_calls) == 2
    assert http_protocols.calls == []


def test_concurrency_limit_stops_at_timeout(monkeypatch, http_protocols):
    monkeypatch.setattr(agent_provider, "_CONCURRENCY_RETRY_INITIAL_SECONDS", 0.05)
    monkeypatch.setattr(agent_provider, "_CONCURRENCY_RETRY_MAX_SECONDS", 0.05)
    monkeypatch.setattr(agent_provider, "run_timeout_sec", lambda: 0.15)
    daemon = _install(
        monkeypatch,
        FakeDaemon(
            run_effects=[
                DaemonAgentProviderError("concurrency_limit", "busy", provider="codex", http_status=503)
            ]
        ),
    )

    with pytest.raises(AgentProviderError) as exc:
        _prepared().complete([{"role": "user", "content": "hi"}])

    assert exc.value.code == "concurrency_limit"
    assert len(daemon.run_calls) >= 2
    assert http_protocols.calls == []


@pytest.mark.parametrize(
    ("prompt", "status_effects", "expected_runs", "expected_text"),
    [
        (
            "recovery poll prompt: finished run",
            [
                {"status": "running"},
                {"status": "completed", "result": {"text": "recovered reply", "usage": {"input_tokens": 1}}},
            ],
            1,
            "recovered reply",
        ),
        (
            "recovery poll prompt: daemon restarted",
            [
                {"status": "running"},
                DaemonAgentProviderError("run_not_found", "no such run", provider="codex"),
            ],
            2,
            "fresh reply",
        ),
    ],
)
def test_recovery_polls_until_a_finished_run_or_a_restarted_daemon(
    monkeypatch, http_protocols, prompt, status_effects, expected_runs, expected_text
):
    monkeypatch.setattr(agent_provider, "_RECOVERY_POLL_INTERVAL_SECONDS", 0.01)
    lost = DaemonAgentProviderError("provider_unavailable", "connection lost", provider="codex")
    lost.run_id = "run-lost"
    daemon = _install(
        monkeypatch,
        FakeDaemon(
            run_effects=[lost, {"text": "fresh reply", "usage": {"input_tokens": 1}}],
            status_effects=status_effects,
        ),
    )
    prepared = _prepared()

    with pytest.raises(AgentProviderError) as exc:
        prepared.complete([{"role": "user", "content": prompt}])
    assert exc.value.code == "provider_unavailable"
    assert len(daemon.run_calls) == 1

    payload = prepared.complete([{"role": "user", "content": prompt}])

    assert payload["choices"][0]["message"]["content"] == expected_text
    assert len(daemon.run_calls) == expected_runs
    assert len(daemon.status_calls) == 2
    assert http_protocols.calls == []


def test_complete_caps_the_daemon_timeout_at_the_run_deadline(monkeypatch, http_protocols):
    daemon = _install(
        monkeypatch,
        FakeDaemon(run_effects=[{"text": "ok", "usage": {"input_tokens": 1}}]),
    )
    deadline = time.monotonic() + 15.0

    _prepared().complete([{"role": "user", "content": "hi"}], deadline=deadline)

    assert 0 < daemon.run_calls[0]["timeout_sec"] <= 15.0
    assert http_protocols.calls == []


def test_stream_caps_the_daemon_timeout_at_the_run_deadline(monkeypatch, http_protocols):
    daemon = _install(
        monkeypatch,
        FakeDaemon(stream_effects=[[{"type": "result", "text": "ok", "usage": {"input_tokens": 1}}]]),
    )
    deadline = time.monotonic() + 15.0

    events = list(_prepared().stream([{"role": "user", "content": "hi"}], deadline=deadline))

    assert events[-1]["type"] == "done"
    assert 0 < daemon.stream_calls[0]["timeout_sec"] <= 15.0
    assert http_protocols.calls == []


def test_complete_does_not_start_the_daemon_after_the_run_deadline(monkeypatch, http_protocols):
    daemon = _install(monkeypatch, FakeDaemon())

    with pytest.raises(AgentProviderError) as exc:
        _prepared().complete([{"role": "user", "content": "hi"}], deadline=time.monotonic() - 1.0)

    assert exc.value.code == "timeout"
    assert exc.value.status_code == 504
    assert daemon.run_calls == []
    assert http_protocols.calls == []


def test_stream_does_not_start_the_daemon_after_the_run_deadline(monkeypatch, http_protocols):
    daemon = _install(monkeypatch, FakeDaemon())

    with pytest.raises(AgentProviderError) as exc:
        list(_prepared().stream([{"role": "user", "content": "hi"}], deadline=time.monotonic() - 1.0))

    assert exc.value.code == "timeout"
    assert exc.value.status_code == 504
    assert daemon.stream_calls == []
    assert http_protocols.calls == []


def test_without_a_deadline_the_run_timeout_is_the_floor(monkeypatch, http_protocols):
    monkeypatch.setattr(agent_provider, "run_timeout_sec", lambda: 600.0)
    daemon = _install(
        monkeypatch,
        FakeDaemon(
            run_effects=[{"text": "ok", "usage": {"input_tokens": 1}}],
            stream_effects=[[{"type": "result", "text": "ok", "usage": {"input_tokens": 1}}]],
        ),
    )
    prepared = _prepared()

    prepared.complete([{"role": "user", "content": "hi"}], timeout=5.0)
    list(prepared.stream([{"role": "user", "content": "hi"}], timeout=5.0))

    assert daemon.run_calls[0]["timeout_sec"] > 599.0
    assert daemon.stream_calls[0]["timeout_sec"] > 599.0
    assert http_protocols.calls == []


def _dispatch_fixture_provider(monkeypatch, provider: AgentProvider) -> None:
    monkeypatch.setattr(
        agent_provider_registry, "get_agent_provider", lambda clerk_user_id, provider_id: provider
    )


@pytest.mark.usefixtures("self_hosted_edition")
def test_dispatch_resolves_agent_sources_and_rejects_unsupported_capabilities(monkeypatch, http_protocols):
    _dispatch_fixture_provider(monkeypatch, _provider())

    assert resolve_endpoint_for_dispatch("clerk_test", "agent:codex", "gpt-6") == "agent:codex"
    assert (
        resolve_endpoint_for_dispatch("clerk_test", "agent:codex", "gpt-6", needs=Capability.SESSION)
        == "agent:codex"
    )
    assert resolve_endpoint_for_user("clerk_test", "agent:codex") == "agent:codex"

    with pytest.raises(AgentProviderError) as tools:
        resolve_endpoint_for_dispatch("clerk_test", "agent:codex", "gpt-6", needs=Capability.TOOLS)
    assert tools.value.code == "capability_unsupported"
    assert tools.value.status_code == 422

    _dispatch_fixture_provider(monkeypatch, _provider(sessions=False))
    with pytest.raises(AgentProviderError) as sessions:
        resolve_endpoint_for_dispatch(
            "clerk_test", "agent:codex", "gpt-6", needs=Capability.SESSION
        )
    assert sessions.value.code == "capability_unsupported"
    assert sessions.value.status_code == 422
    assert "newer Skiplec daemon" in sessions.value.message
    assert resolve_endpoint_for_dispatch("clerk_test", "agent:codex", "gpt-6") == "agent:codex"

    with pytest.raises(AgentProviderError) as empty:
        resolve_endpoint_for_dispatch("clerk_test", "agent:codex", "")
    assert empty.value.code == "model_unavailable"


@pytest.mark.usefixtures("self_hosted_edition")
def test_dispatch_rejects_disabled_provider_and_hidden_model(monkeypatch, http_protocols):
    _dispatch_fixture_provider(monkeypatch, _provider(enabled=False))
    with pytest.raises(AgentProviderError) as disabled:
        resolve_endpoint_for_dispatch("clerk_test", "agent:codex", "gpt-6")
    assert disabled.value.code == "provider_disabled"
    assert disabled.value.status_code == 422

    _dispatch_fixture_provider(monkeypatch, _provider(hidden=("gpt-6",)))
    with pytest.raises(AgentProviderError) as hidden:
        resolve_endpoint_for_dispatch("clerk_test", "agent:codex", "gpt-6")
    assert hidden.value.code == "model_unavailable"

    with pytest.raises(AgentProviderError) as get_hidden:
        get_endpoint_config("clerk_test", "agent:codex", "gpt-6")
    assert get_hidden.value.code == "model_unavailable"
    assert http_protocols.calls == []


def test_hosted_edition_rejects_agent_sources():
    with pytest.raises(AgentProviderError) as exc:
        resolve_endpoint_for_dispatch("clerk_test", "agent:codex", "gpt-6")
    assert exc.value.code == "provider_unknown"
    assert exc.value.status_code == 422
    with pytest.raises(AgentProviderError) as get_exc:
        get_endpoint_config("clerk_test", "agent:codex", "gpt-6")
    assert get_exc.value.code == "provider_unknown"


@pytest.mark.usefixtures("self_hosted_edition")
def test_get_endpoint_config_returns_agent_driver_shape(monkeypatch, http_protocols):
    provider = _provider(models=("gpt-6", "secret"), hidden=("secret",))
    _dispatch_fixture_provider(monkeypatch, provider)

    config = get_endpoint_config("clerk_test", "agent:codex", "gpt-6")

    assert config.endpoint_id == "agent:codex"
    assert config.display_name == "Codex"
    assert config.driver == "agent_daemon"
    assert config.base_url == ""
    assert config.api_key == ""
    assert config.default_model == "gpt-6"
    assert config.model_ids == ["gpt-6"]
    assert config.is_active is False
    assert config.agent is provider


def test_agent_protocol_error_codes_map_to_http_status_and_reachability():
    unreached = {
        "provider_unavailable",
        "not_installed",
        "not_signed_in",
        "sandbox_unavailable",
        "checking",
        "probe_failed",
        "unauthorized",
        "model_unavailable",
        "provider_disabled",
        "provider_unknown",
        "capability_unsupported",
        "protocol_version_mismatch",
        "concurrency_limit",
    }
    expected_status = {
        "not_installed": 503,
        "not_signed_in": 503,
        "sandbox_unavailable": 503,
        "checking": 503,
        "probe_failed": 503,
        "protocol_version_mismatch": 503,
        "unauthorized": 503,
        "provider_unavailable": 503,
        "provider_auth_error": 502,
        "provider_error": 502,
        "provider_permission_denied": 502,
        "provider_rate_limited": 429,
        "provider_quota_exhausted": 429,
        "rate_limited": 429,
        "timeout": 504,
        "cancelled": 499,
        "provider_disabled": 422,
        "provider_unknown": 422,
        "model_unavailable": 422,
        "capability_unsupported": 422,
        "something_else": 502,
    }
    for code, status in expected_status.items():
        error = AgentProviderError(code, f"failed: {code}", provider="codex")
        assert error.status_code == status, code
        assert error.reached_upstream is (code not in unreached), code
        assert error.code == code
        assert error.message == f"failed: {code}"


@pytest.mark.usefixtures("self_hosted_edition")
def test_bare_codex_is_an_ordinary_endpoint_and_calls_http_protocol(monkeypatch, http_protocols):
    config = EndpointRuntimeConfig(
        endpoint_id="codex",
        display_name="Codex",
        driver="openai_chat",
        base_url="https://api.example.com/v1",
        models_url="",
        api_key="sk-test-key",
        default_model="gpt-6",
        model_ids=["gpt-6"],
        is_active=True,
    )
    monkeypatch.setattr(endpoints, "get_endpoint_config", lambda *_args: config)
    called: list[str] = []

    def chat_complete(*args, **kwargs):
        called.append("openai_chat")
        return {"choices": [{"message": {"content": "from http"}}], "usage": {"prompt_tokens": 1}}

    monkeypatch.setattr(protocols, "openai_chat_complete", chat_complete)
    daemon = _install(monkeypatch, FakeDaemon())

    prepared = core.prepare_chat(
        "clerk_test", "codex", "gpt-6", attribution=CallAttribution("chat")
    )
    payload = prepared.complete([{"role": "user", "content": "hi"}])

    assert prepared.endpoint.protocol == "openai_chat"
    assert prepared.attribution.provider == "pi"
    assert payload["choices"][0]["message"]["content"] == "from http"
    assert called == ["openai_chat"]
    assert daemon.run_calls == []
    assert http_protocols.calls == []


@pytest.mark.usefixtures("self_hosted_edition")
def test_bare_codex_without_endpoint_is_not_routed_to_agent(monkeypatch, http_protocols):
    monkeypatch.setattr(
        agent_provider_registry, "get_agent_provider", lambda clerk_user_id, provider_id: _provider()
    )
    with pytest.raises(DispatchSelectionError) as exc:
        resolve_endpoint_for_dispatch(
            "clerk_test",
            "codex",
            "gpt-6",
        )
    assert exc.value.code == "endpoint_missing"
    assert exc.value.endpoint_id == "codex"


def test_cancel_event_does_not_leak_into_extra(monkeypatch, http_protocols):
    daemon = _install(
        monkeypatch, FakeDaemon(run_effects=[{"text": "ok", "usage": {"input_tokens": 1}}])
    )
    from app.gateway.service import GatewayChatService

    service = GatewayChatService(_prepared())
    payload = service.generate_response(
        [{"role": "user", "content": "hi"}],
        model="gpt-6",
        cancel_event=threading.Event(),
    )
    assert payload["choices"][0]["message"]["content"] == "ok"
    assert set(daemon.run_calls[0]) == {
        "provider",
        "model",
        "prompt",
        "system_prompt",
        "output_schema",
        "effort",
        "timeout_sec",
        "images",
        "cancel_event",
    }
    assert http_protocols.calls == []


class ToolTurnDaemon(FakeDaemon):
    def __init__(self, *, after: str = "Answer", final_text: str = "Answer", session: dict | None = None) -> None:
        super().__init__()
        self.after = after
        self.final_text = final_text
        self.session = session

    def stream(self, **kwargs):
        self.stream_calls.append(kwargs)
        yield {"type": "text", "text": "Checking. "}
        yield {
            "type": "tool_call",
            "run_id": "run-1",
            "call_id": "call-1",
            "name": "search_notes",
            "arguments": {"query": "mitosis"},
        }
        assert self.tool_result_received.wait(3.0), "the tool result was not posted"
        yield {"type": "text", "text": self.after}
        result: dict = {
            "type": "result",
            "text": self.final_text,
            "usage": {"input_tokens": 4, "output_tokens": 2},
        }
        if self.session is not None:
            result["session"] = self.session
        yield result


def test_stream_turn_runs_a_tool_between_text_and_reports_final_only_when_it_differs(
    monkeypatch, http_protocols
):
    daemon = _install(
        monkeypatch,
        ToolTurnDaemon(session={"id": "chat-1", "harness_session_id": "harness-1"}),
    )
    calls: list[tuple] = []

    def call_tool(call_id, name, arguments):
        calls.append((call_id, name, arguments))
        return {"content": [{"type": "text", "text": "2 notes"}], "is_error": False}

    tools = [{"name": "search_notes", "description": "Search notes", "input_schema": {"type": "object"}}]
    turn = agent_provider.AgentTurn(
        tools=tools, call_tool=call_tool, session_id="chat-1", resume="chat-0", mode="plan", max_turns=3
    )
    messages = [
        {"role": "system", "content": "rules"},
        {"role": "user", "content": "earlier question"},
        {"role": "assistant", "content": "earlier answer"},
        {"role": "user", "content": "current question"},
    ]

    events = list(_prepared().stream(messages, preview=True, agent_turn=turn))

    assert [event["type"] for event in events] == [
        "text",
        "tool_call",
        "text",
        "session",
        "usage",
        "done",
    ]
    assert events[0] == {"type": "text", "text": "Checking. "}
    assert events[1] == {
        "type": "tool_call",
        "id": "call-1",
        "name": "search_notes",
        "arguments": {"query": "mitosis"},
    }
    assert events[2] == {"type": "text", "text": "Answer"}
    assert events[3] == {
        "type": "session",
        "session": {"id": "chat-1", "harness_session_id": "harness-1"},
    }
    assert calls == [("call-1", "search_notes", {"query": "mitosis"})]
    assert daemon.tool_result_calls == [
        {
            "run_id": "run-1",
            "call_id": "call-1",
            "content": [{"type": "text", "text": "2 notes"}],
            "is_error": False,
            "provider": "codex",
        }
    ]
    call = daemon.stream_calls[0]
    assert call["prompt"] == "current question"
    assert call["system_prompt"] == "rules"
    assert call["tools"] == tools
    assert call["mode"] == "plan"
    assert call["max_turns"] == 3
    assert call["session"] == {"id": "chat-1", "resume": "chat-0"}
    assert call["images"] is None
    assert http_protocols.calls == []

    _install(monkeypatch, ToolTurnDaemon(after="Answer", final_text="A longer answer"))
    events = list(
        _prepared().stream(
            messages,
            preview=True,
            agent_turn=agent_provider.AgentTurn(tools=tools, call_tool=call_tool),
        )
    )
    assert [event["type"] for event in events] == [
        "text",
        "tool_call",
        "text",
        "final",
        "usage",
        "done",
    ]
    assert events[3] == {"type": "final", "text": "A longer answer"}
    assert http_protocols.calls == []


def test_stream_turn_resume_sends_only_the_latest_question(monkeypatch, http_protocols):
    daemon = _install(
        monkeypatch,
        FakeDaemon(
            stream_effects=[[{"type": "result", "text": "ok", "usage": {"input_tokens": 1}}]]
        ),
    )
    messages = [
        {"role": "system", "content": "rules"},
        {
            "role": "user",
            "content": [
                {"type": "text", "text": "earlier"},
                {"type": "image_url", "image_url": {"url": "data:image/png;base64,aGk="}},
            ],
        },
        {"role": "assistant", "content": "previous"},
        {
            "role": "user",
            "content": [
                {"type": "text", "text": "now"},
                {"type": "image_url", "image_url": {"url": "data:image/jpeg;base64,aGU="}},
            ],
        },
    ]

    events = list(
        _prepared(capability=Capability.VISION).stream(
            messages,
            agent_turn=agent_provider.AgentTurn(
                tools=[],
                call_tool=lambda *args: {"content": [], "is_error": False},
                session_id="chat-1",
                resume="chat-0",
            ),
        )
    )

    assert events[-1]["type"] == "done"
    call = daemon.stream_calls[0]
    assert call["prompt"] == "now\n[image 1]"
    assert call["images"] == [{"media_type": "image/jpeg", "data": "aGU="}]
    assert call["system_prompt"] == "rules"
    assert call["session"] == {"id": "chat-1", "resume": "chat-0"}
    assert http_protocols.calls == []


@pytest.mark.parametrize(
    "first_failure",
    [
        pytest.param(
            DaemonAgentProviderError("session_not_found", "session gone", provider="codex"),
            id="http 404",
        ),
        pytest.param(
            [DaemonAgentProviderError("session_not_found", "session gone", provider="codex")],
            id="stream error",
        ),
    ],
)
def test_stream_turn_retries_once_with_full_history_when_the_session_is_gone(
    monkeypatch, http_protocols, first_failure
):
    fresh = [{"type": "result", "text": "fresh answer", "usage": {"input_tokens": 2}}]
    daemon = _install(monkeypatch, FakeDaemon(stream_effects=[first_failure, fresh]))
    messages = [
        {"role": "system", "content": "rules"},
        {"role": "user", "content": "earlier question"},
        {"role": "assistant", "content": "earlier answer"},
        {"role": "user", "content": "current question"},
    ]

    events = list(
        _prepared().stream(
            messages,
            agent_turn=agent_provider.AgentTurn(
                tools=[],
                call_tool=lambda *args: {"content": [], "is_error": False},
                session_id="chat-1",
                resume="chat-0",
            ),
        )
    )

    assert [event for event in events if event["type"] in {"text", "final"}] == [
        {"type": "text", "text": "fresh answer"}
    ]
    assert events[-1]["type"] == "done"
    assert len(daemon.stream_calls) == 2
    first_call, second_call = daemon.stream_calls
    assert first_call["session"] == {"id": "chat-1", "resume": "chat-0"}
    assert first_call["prompt"] == "current question"
    assert second_call["session"] == {"id": "chat-1"}
    assert "resume" not in second_call["session"]
    assert second_call["prompt"] == (
        "Earlier conversation, oldest first:\n\n"
        "User:\nearlier question\n\n"
        "Assistant:\nearlier answer\n\n"
        "Current message:\ncurrent question"
    )
    assert second_call["system_prompt"] == "rules"
    assert http_protocols.calls == []


def test_stream_turn_session_retry_failure_is_raised_after_two_requests(monkeypatch, http_protocols):
    error = DaemonAgentProviderError("session_not_found", "session gone", provider="codex")
    daemon = _install(monkeypatch, FakeDaemon(stream_effects=[error, error]))

    with pytest.raises(AgentProviderError) as exc:
        list(
            _prepared().stream(
                [{"role": "user", "content": "hi"}],
                agent_turn=agent_provider.AgentTurn(
                    tools=[],
                    call_tool=lambda *args: {"content": [], "is_error": False},
                    session_id="chat-1",
                    resume="chat-0",
                ),
            )
        )

    assert exc.value.code == "session_not_found"
    assert len(daemon.stream_calls) == 2
    assert http_protocols.calls == []


def test_stream_turn_reports_tool_exceptions_and_ignores_a_finished_run(monkeypatch, http_protocols):
    daemon = _install(monkeypatch, ToolTurnDaemon(after="", final_text="Done"))

    def call_tool(call_id, name, arguments):
        raise RuntimeError("search exploded")

    events = list(
        _prepared().stream(
            [{"role": "user", "content": "hi"}],
            agent_turn=agent_provider.AgentTurn(tools=[], call_tool=call_tool),
        )
    )

    assert daemon.tool_result_calls[0]["is_error"] is True
    assert daemon.tool_result_calls[0]["content"] == [{"type": "text", "text": "search exploded"}]
    assert {"type": "text", "text": "Done"} in events
    assert events[-1]["type"] == "done"

    daemon2 = _install(monkeypatch, ToolTurnDaemon(after="", final_text="Done"))
    daemon2.tool_result_effects = [False]
    events2 = list(
        _prepared().stream(
            [{"role": "user", "content": "hi"}],
            agent_turn=agent_provider.AgentTurn(
                tools=[],
                call_tool=lambda *args: {"content": [{"type": "text", "text": "ok"}], "is_error": False},
            ),
        )
    )

    assert {"type": "text", "text": "Done"} in events2
    assert events2[-1]["type"] == "done"
    assert daemon2.cancel_calls == []
    assert http_protocols.calls == []


def test_stream_turn_cancel_while_waiting_for_a_tool_raises_cancelled(monkeypatch, http_protocols):
    class CancelWhileToolDaemon(FakeDaemon):
        def __init__(self) -> None:
            super().__init__()
            self.saw_cancel = False

        def stream(self, **kwargs):
            self.stream_calls.append(kwargs)
            yield {"type": "text", "text": "before"}
            yield {
                "type": "tool_call",
                "run_id": "run-1",
                "call_id": "call-1",
                "name": "slow",
                "arguments": {},
            }
            assert kwargs["cancel_event"].wait(2.0), "cancel event was not set"
            self.saw_cancel = True
            raise DaemonAgentProviderError("cancelled", "Agent Provider run was cancelled.", provider="codex")

    daemon = _install(monkeypatch, CancelWhileToolDaemon())
    cancel_event = threading.Event()
    release_tool = threading.Event()

    def call_tool(call_id, name, arguments):
        assert release_tool.wait(2.0)
        return {"content": [{"type": "text", "text": "late"}], "is_error": False}

    events = _prepared().stream(
        [{"role": "user", "content": "hi"}],
        cancel_event=cancel_event,
        agent_turn=agent_provider.AgentTurn(tools=[], call_tool=call_tool),
    )
    assert next(events) == {"type": "text", "text": "before"}
    assert next(events) == {
        "type": "tool_call",
        "id": "call-1",
        "name": "slow",
        "arguments": {},
    }
    cancel_event.set()
    with pytest.raises(AgentProviderError) as exc:
        next(events)
    release_tool.set()

    assert exc.value.code == "cancelled"
    assert daemon.saw_cancel is True
    assert http_protocols.calls == []


def test_stream_turn_records_agent_usage_at_zero_amount(monkeypatch, http_protocols):
    from app.billing.token_service import TokenService

    records: list = []

    def capture(self, record, **kwargs):
        records.append(record)
        return record.amount

    monkeypatch.setattr(TokenService, "record_usage", capture)
    _install(
        monkeypatch,
        FakeDaemon(
            stream_effects=[
                [{"type": "result", "text": "ok", "usage": {"input_tokens": 5, "output_tokens": None}}]
            ]
        ),
    )

    events = list(
        _prepared().stream(
            [{"role": "user", "content": "hi"}],
            agent_turn=agent_provider.AgentTurn(
                tools=[], call_tool=lambda *args: {"content": [], "is_error": False}
            ),
        )
    )

    assert events[-1]["type"] == "done"
    assert len(records) == 1
    record = records[0]
    assert record.amount == 0
    assert record.endpoint == "agent:codex"
    assert record.provider == "codex"
    assert record.status == "success"
    assert record.input_tokens == 5
    assert record.output_tokens is None
    assert record.cache_read_tokens is None
    assert record.cache_write_tokens is None
    assert http_protocols.calls == []


def test_stream_turn_failure_propagates_without_falling_back(monkeypatch, http_protocols):
    error = DaemonAgentProviderError("provider_error", "task failed", provider="codex")
    daemon = _install(monkeypatch, FakeDaemon(stream_effects=[error]))

    with pytest.raises(GatewayError) as exc:
        list(
            _prepared().stream(
                [{"role": "user", "content": "hi"}],
                agent_turn=agent_provider.AgentTurn(
                    tools=[], call_tool=lambda *args: {"content": [], "is_error": False}
                ),
            )
        )

    assert isinstance(exc.value, AgentProviderError)
    assert exc.value.code == "provider_error"
    assert len(daemon.stream_calls) == 1
    assert http_protocols.calls == []


def test_agent_turn_requires_an_external_agent_endpoint(monkeypatch, http_protocols):
    daemon = _install(monkeypatch, FakeDaemon())
    endpoint = GatewayEndpoint(
        provider_id="openai",
        display_name="OpenAI",
        driver="openai_chat",
        protocol="openai_chat",
        base_url="https://api.example.com/v1",
        api_key="sk-test",
        model="gpt-4o-mini",
        default_model="gpt-4o-mini",
        model_ids=("gpt-4o-mini",),
    )
    prepared = core.PreparedChat(
        endpoint=endpoint,
        capability=Capability.CHAT,
        clerk_user_id="clerk_test",
        attribution=CallAttribution("chat"),
    )

    with pytest.raises(GatewayRequestError) as exc:
        list(
            prepared.stream(
                [{"role": "user", "content": "hi"}],
                agent_turn=agent_provider.AgentTurn(
                    tools=[], call_tool=lambda *args: {"content": [], "is_error": False}
                ),
            )
        )

    assert exc.value.code == "invalid_request"
    assert daemon.stream_calls == []
    assert http_protocols.calls == []
