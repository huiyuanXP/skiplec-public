"""Paid calls, retries and recovery of a three-step recipe."""

import asyncio
import json
import os
import shutil
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from contextvars import ContextVar
from dataclasses import replace
from pathlib import Path
from unittest.mock import ANY, Mock

import httpx
import pytest
from pydantic import BaseModel, TypeAdapter
from sqlalchemy.exc import OperationalError

# isort: split
from app.billing.token_service import TokenService
from app.gateway import agent_provider as agent_provider_mod
from app.gateway import protocols
from app.gateway.billing import CallAttribution
from app.gateway.endpoints import GatewayEndpoint
from app.gateway.errors import (
    BillingBlockedError,
    GatewayError,
    InsufficientBalanceError,
    UpstreamError,
    UpstreamTimeoutError,
)
from app.kernel import recipe_runner as runner
from app.kernel import recipes
from app.kernel.recipe_runner import (
    AgentTools,
    Outcome,
    RecipeRun,
    ReplyRejected,
    RunDeadlineExceeded,
    RunOptions,
    StepCall,
    StepFailed,
    StepWork,
    recipe_run,
)
from app.kernel.recipes import Recipe, RecipeDeclarationError, Step
from app.llm import agent_provider_registry
from app.llm.agent_provider_registry import AgentProvider, CatalogModel, ProviderCapabilities
from app.llm.daemon_client import AgentProviderError as DaemonAgentProviderError
from app.llm.reply import REFUSED, TRUNCATED
from app.llm.usage import Usage
from app.persistence.locking import NamedLockTimeout
from app.shared.agents_bridge import AgentBridgeError
from app.shared.path_helper import StorageReadError, StorageWriteError, UniversalFileHandler

KEYS = ["a", "b", "c", "d"]
OUTLINE = json.dumps({"chapters": KEYS})
TEXT = "# a\n# b\n# c\n# d"
USAGE = Usage(input_tokens=2, output_tokens=1, cost_usd=0.25)
STORED = TypeAdapter(Outcome)


class Outline(BaseModel):
    chapters: list[str]


class FileCheckpoint:
    def __init__(self, folder, key):
        self.path = str(Path(folder) / f"{key}.json")

    def load(self, fingerprint):
        def accept(contents):
            saved = STORED.validate_json(contents[0])
            return saved if saved.fingerprint == fingerprint else None

        return UniversalFileHandler.load_checkpoint((self.path,), accept)

    def save(self, outcome):
        UniversalFileHandler.write_checkpoint(self.path, STORED.dump_json(outcome).decode())


def messages(key):
    return [{"role": "system", "content": "Write"}, {"role": "user", "content": key}]


def outline(run):
    return [
        StepCall("plan", "Plan", messages(run.inputs), lambda data: data.chapters, FileCheckpoint(run.folder, "plan"))
    ]


def chapters(run):
    def accept(text):
        if not text.startswith("# "):
            raise ReplyRejected("missing heading")
        return text

    return [
        StepCall(key, f"Chapter {key}", messages(key), accept, FileCheckpoint(run.folder, key), lambda: "original")
        for key in run.value("outline")
    ]


PLAN = Step("outline", "Outline", "Plan", ("source",), "outline", output=Outline, plan=outline)
WRITE = Step("write", "Write", "Write", ("outline",), "chapter", per="chapter", plan=chapters)
JOIN = Step("join", "Join", "Join", ("chapter",), "note", compute=lambda run: "\n".join(run.values("write")))
RECIPE = Recipe("test.generate", "Test", "test_generation", (PLAN, WRITE, JOIN))
OPTIONS = RunOptions("test-model", retry_wait=0)


@pytest.fixture(autouse=True)
def catalog(monkeypatch):
    monkeypatch.setattr(recipes, "_recipes", {RECIPE.name: RECIPE})


def start(folder, **options):
    return recipe_run(RECIPE.name, str(folder), replace(OPTIONS, **options))


def answer(messages, *args, **kwargs):
    key = messages[1]["content"]
    return (OUTLINE if key == "plan" else f"# {key}"), USAGE


@pytest.fixture
def model(monkeypatch):
    mock = Mock(side_effect=answer)
    monkeypatch.setattr(runner, "complete", mock)
    return mock


def keys(model):
    return [call.args[0][1]["content"] for call in model.call_args_list]


def test_order_progress_usage_context_and_reuse(tmp_path, model):
    writer = ContextVar("writer")
    writer.set("author")
    last = threading.Event()

    def respond(messages, *args, **kwargs):
        assert writer.get() == "author"
        if messages[1]["content"] == "a":
            assert last.wait(5)
        if messages[1]["content"] == "d":
            last.set()
        return answer(messages)

    model.side_effect = respond
    progress = []
    with start(tmp_path, on_progress=lambda *args: progress.append(args)) as run:
        assert run.execute("plan") == TEXT
        assert run.usage == Usage(input_tokens=10, output_tokens=5, cost_usd=1.25)
        assert [result.key for result in run.outcomes["write"]] == KEYS
    assert sorted(keys(model)) == [*KEYS, "plan"]
    assert model.call_args_list[0].kwargs["json_schema"] == Outline.model_json_schema()
    assert model.call_args_list[0].kwargs["purpose"] == RECIPE.purpose
    assert progress == [
        (step, n, total) for step, total in (("outline", 1), ("write", 4), ("join", 1)) for n in range(total + 1)
    ]
    model.reset_mock()
    with start(tmp_path) as run:
        assert run.execute("plan") == TEXT
        assert run.usage == Usage()
        assert all(item.reused for step in ("outline", "write") for item in run.outcomes[step])
    model.assert_not_called()


def test_a_lazily_chosen_model_is_part_of_the_checkpoint_fingerprint(tmp_path, model):
    choose = Mock(return_value=("endpoint", "chosen"))
    with start(tmp_path, model="", choose_model=choose, concurrency=1) as run:
        assert run.execute("plan") == TEXT
    choose.assert_called_once()
    assert keys(model) == ["plan", *KEYS]
    assert all(call.args[1] == "chosen" for call in model.call_args_list)
    choose.reset_mock()
    model.reset_mock()
    with start(tmp_path, model="", choose_model=choose, concurrency=1) as run:
        assert run.execute("plan") == TEXT
        assert run.usage == Usage()
    choose.assert_called_once()
    model.assert_not_called()
    choose.return_value = ("endpoint", "other")
    with start(tmp_path, model="", choose_model=choose, concurrency=1) as run:
        assert run.execute("plan") == TEXT
    assert keys(model) == ["plan", *KEYS]


def test_cancel_with_two_calls_in_flight_then_resume(tmp_path, model):
    stop = threading.Event()
    pair = threading.Barrier(2, action=stop.set, timeout=5)

    def respond(messages, *args, **kwargs):
        if messages[1]["content"] in ("a", "b"):
            pair.wait()
        return answer(messages)

    model.side_effect = respond
    with start(tmp_path, concurrency=2, should_stop=stop.is_set) as run:
        with pytest.raises(asyncio.CancelledError):
            run.execute("plan")
        assert run.usage == USAGE + USAGE + USAGE
    assert sorted(keys(model)) == ["a", "b", "plan"]
    model.reset_mock()
    with start(tmp_path) as run:
        assert run.execute("plan") == TEXT
        assert run.usage == USAGE + USAGE
    assert sorted(keys(model)) == ["c", "d"]


def test_cancel_wakes_backoff(tmp_path, model):
    stop = threading.Event()

    def fail(*args, **kwargs):
        stop.set()
        raise TimeoutError("offline")

    model.side_effect = fail
    with start(tmp_path, should_stop=stop.is_set, retry_wait=20) as run:
        before = time.monotonic()
        with pytest.raises(asyncio.CancelledError):
            run.execute("plan")
        assert time.monotonic() - before < 5
    model.assert_called_once()


def test_provider_failure_allows_independent_work_and_only_missing_call_retries(tmp_path, model, monkeypatch):
    skipped = Outcome("ready", value="ready", status="skipped")
    independent = Step("other", "Other", "Other", ("source",), "other", plan=lambda run: [skipped])
    monkeypatch.setitem(recipes._recipes, RECIPE.name, replace(RECIPE, steps=(*RECIPE.steps, independent)))

    def respond(messages, *args, **kwargs):
        if messages[1]["content"] == "b":
            raise TimeoutError("offline")
        return answer(messages)

    model.side_effect = respond
    with start(tmp_path) as run:
        assert run.execute("plan") == "ready"
        assert run.outcomes["other"][0] is skipped
        assert [result.status for result in run.outcomes["write"]] == ["done", "failed", "done", "done"]
        with pytest.raises(StepFailed, match="Chapter b.*offline"):
            run.values("write")
        with pytest.raises(StepFailed, match="Chapter b.*offline"):
            run.value("join")
    assert sorted(keys(model)) == ["a", "b", "b", "b", "c", "d", "plan"]
    model.reset_mock()
    model.side_effect = answer
    with start(tmp_path) as run:
        run.execute("plan")
        assert run.value("join") == TEXT
    assert keys(model) == ["b"]


def test_invalid_schema_feedback_and_repaired_json(tmp_path, model):
    def respond(messages, *args, **kwargs):
        if messages[1]["content"] == "plan":
            return ('{"bad": 1}' if len(messages) == 2 else "```json\n{chapters:['a','b','c','d']}\n```"), USAGE
        return answer(messages)

    model.side_effect = respond
    with start(tmp_path) as run:
        assert run.execute("plan") == TEXT
        assert run.usage.total_tokens == 6 * USAGE.total_tokens
    assert model.call_count == 6
    previous, feedback = model.call_args_list[1].args[0][-2:]
    assert previous == {"role": "assistant", "content": '{"bad": 1}'}
    assert feedback["role"] == "user" and "chapters" in feedback["content"] and "完整" in feedback["content"]


def test_rejected_chapter_falls_back_and_is_saved(tmp_path, model):
    def respond(messages, *args, **kwargs):
        return ("bad", USAGE) if messages[1]["content"] == "a" else answer(messages)

    model.side_effect = respond
    with start(tmp_path, concurrency=1) as run:
        assert run.execute("plan") == TEXT.replace("# a", "original")
        item = run.outcomes["write"][0]
        assert (item.status, item.attempts, item.error) == ("fallback", 3, "missing heading")
        assert item.usage == USAGE + USAGE + USAGE
    assert keys(model) == ["plan", "a", "a", "a", "b", "c", "d"]
    assert "missing heading" in model.call_args_list[2].args[0][-1]["content"]
    model.reset_mock()
    with start(tmp_path) as run:
        assert run.execute("plan") == TEXT.replace("# a", "original")
        assert run.usage == Usage()
    model.assert_not_called()


def test_no_fallback_counts_blank_and_truncated_replies(tmp_path, model):
    model.side_effect = [("  ", USAGE), ReplyRejected("length", reply="half", usage=USAGE), ("{}", USAGE)]
    with start(tmp_path) as run:
        with pytest.raises(StepFailed, match="(?s)Plan.*chapters"):
            run.execute("plan")
        assert run.usage == USAGE + USAGE + USAGE
        assert run.outcomes["outline"][0].status == "failed"
    assert keys(model) == ["plan"] * 3
    assert model.call_args.args[0][-2] == {"role": "assistant", "content": "half"}
    assert not (tmp_path / "plan.json").exists()


def test_read_error_before_any_charge(tmp_path, model, monkeypatch):
    monkeypatch.setattr(FileCheckpoint, "load", Mock(side_effect=StorageReadError("storage")))
    with start(tmp_path) as run, pytest.raises(StorageReadError, match="storage"):
        run.execute("plan")
    model.assert_not_called()


def test_fatal_error_drains_paid_sibling_before_raising(tmp_path, model):
    pair = threading.Barrier(2, timeout=5)
    error = BillingBlockedError("blocked")
    observed = []

    def respond(messages, *args, **kwargs):
        key = messages[1]["content"]
        if key in ("a", "b"):
            pair.wait()
            if key == "a":
                raise error
            observed.append(run._stopped.wait(5))
        return answer(messages)

    model.side_effect = respond
    with start(tmp_path, concurrency=2) as run:
        with pytest.raises(BillingBlockedError) as caught:
            run.execute("plan")
        assert caught.value is error
        assert observed == [True]
        assert run.usage == USAGE + USAGE
    assert sorted(keys(model)) == ["a", "b", "plan"]
    model.reset_mock()
    model.side_effect = answer
    with start(tmp_path) as run:
        assert run.execute("plan") == TEXT
    assert sorted(keys(model)) == ["a", "c", "d"]


def test_unknown_recipe_never_charges(tmp_path, model):
    with pytest.raises(ValueError, match="test.unknown"), recipe_run("test.unknown", str(tmp_path), OPTIONS):
        pytest.fail("unknown recipe started")
    model.assert_not_called()


@pytest.mark.parametrize("source", ["billing", "save", "accept", "progress"])
def test_fatal_error_stops_queue(tmp_path, model, monkeypatch, source):
    error = {"billing": BillingBlockedError, "save": StorageWriteError}.get(source, RuntimeError)("stop")
    save = FileCheckpoint.save

    def persist(checkpoint, outcome):
        if outcome.key == "a":
            raise error
        save(checkpoint, outcome)

    def progress(step, done, total):
        if source == "progress" and step == "write" and done == 1:
            raise error

    if source == "save":
        monkeypatch.setattr(FileCheckpoint, "save", persist)
    elif source == "billing":
        model.side_effect = [(OUTLINE, USAGE), error]
    elif source == "accept":
        write = replace(
            WRITE, plan=lambda run: [replace(item, accept=Mock(side_effect=error)) for item in chapters(run)]
        )
        monkeypatch.setitem(recipes._recipes, RECIPE.name, replace(RECIPE, steps=(PLAN, write, JOIN)))
    with start(tmp_path, concurrency=1, on_progress=progress) as run:
        with pytest.raises(type(error)) as caught:
            run.execute("plan")
        assert caught.value is error
        assert run.usage == (USAGE if source == "billing" else USAGE + USAGE)
    assert keys(model) == ["plan", "a"]


@pytest.mark.parametrize(
    "finish,refusal",
    [
        ("stop", None),
        ("length", None),
        ("max_tokens", None),
        ("refusal", None),
        ("content_filter", None),
        ("stop", "refused"),
    ],
)
def test_pi_gateway_parameters_and_rejections(monkeypatch, finish, refusal):
    gateway = Mock()
    gateway.return_value = {
        "choices": [{"message": {"content": "reply", "refusal": refusal}, "finish_reason": finish}],
        "usage": {"prompt_tokens": 5, "completion_tokens": 2},
    }
    monkeypatch.setattr(runner.gpt_handler, "generate_response", gateway)
    schema = Outline.model_json_schema()

    def invoke():
        return runner.complete(
            messages("plan"),
            "claude-test",
            "high",
            clerk_user_id="user",
            endpoint="endpoint",
            purpose="test",
            max_tokens=100,
            temperature=0.2,
            json_schema=schema,
            task_id="job",
        )

    if finish == "stop" and not refusal:
        reply, usage = invoke()
    else:
        with pytest.raises(ReplyRejected) as rejected:
            invoke()
        reply, usage = rejected.value.reply, rejected.value.usage
    assert (reply, usage) == ("reply", Usage(input_tokens=5, output_tokens=2))
    gateway.assert_called_once_with(
        clerk_user_id="user",
        provider_id="endpoint",
        attribution=CallAttribution("test", task_id="job"),
        messages=messages("plan"),
        model="claude-test",
        max_tokens=100,
        temperature=0.2,
        reasoning_effort="high",
        response_format={"type": "json_schema", "json_schema": {"name": "reply", "schema": schema}},
        cancel_event=None,
    )


@pytest.mark.parametrize("error", [GatewayError("blocked"), BillingBlockedError("blocked")])
def test_pi_propagates_gateway_error(monkeypatch, error):
    gateway = Mock(side_effect=error)
    monkeypatch.setattr(runner.gpt_handler, "generate_response", gateway)
    with pytest.raises(type(error), match="blocked") as caught:
        runner.complete(messages("plan"), "test", "medium", clerk_user_id="user")
    assert caught.value is error
    gateway.assert_called_once()


@pytest.fixture
def agent_gateway(monkeypatch, self_hosted_edition):
    """Route an external Agent source through the real gateway with a fake daemon and no HTTP calls."""
    monkeypatch.setattr(TokenService, "get_account_balance", lambda self, clerk_user_id: None)
    monkeypatch.setattr(TokenService, "record_usage", lambda self, record, **kwargs: record.amount)
    http_calls: list[str] = []

    def fail(name: str):
        def _record(*args, **kwargs):
            http_calls.append(name)
            raise AssertionError(f"HTTP model protocol {name} must not run for an agent source")

        return _record

    for name in (
        "openai_chat_complete",
        "openai_responses_complete",
        "stream_openai_chat",
        "stream_openai_responses",
    ):
        monkeypatch.setattr(protocols, name, fail(name))
    provider = AgentProvider(
        provider_id="codex",
        label="Codex",
        description="",
        extends="codex",
        enabled=True,
        available=True,
        unavailable_reason="",
        unavailable_code="",
        models=(CatalogModel(id="test-model", label="test-model", hidden=False),),
        modes=(),
        thinking_options=(),
        capabilities=ProviderCapabilities(images=True, structured_output="native", streaming=True),
    )
    monkeypatch.setattr(agent_provider_registry, "get_agent_provider", lambda clerk_user_id, provider_id: provider)

    class FakeDaemon:
        def __init__(self, effects=None, *, cancel_aware=False):
            self.effects = list(effects) if effects is not None else None
            self.cancel_aware = cancel_aware
            self.run_calls: list[dict] = []

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return None

        def close(self):
            return None

        def run(self, **kwargs):
            self.run_calls.append(kwargs)
            if self.cancel_aware:
                event = kwargs.get("cancel_event")
                if event is not None and event.wait(5.0):
                    raise DaemonAgentProviderError(
                        "cancelled", "Agent Provider run was cancelled.", provider=kwargs["provider"]
                    )
            if self.effects is not None:
                item = self.effects.pop(0) if len(self.effects) > 1 else self.effects[0]
                if isinstance(item, BaseException):
                    raise item
                return item
            return {"text": "ok", "usage": {"input_tokens": 1, "output_tokens": 1}}

    daemon = FakeDaemon()
    monkeypatch.setattr(agent_provider_mod, "DaemonClient", lambda *args, **kwargs: daemon)
    return daemon, http_calls


def _agent_start(folder, **options):
    return start(folder, endpoint="agent:codex", model="test-model", clerk_user_id="clerk_test", **options)


def test_external_source_runs_once_through_the_gateway(tmp_path, agent_gateway):
    daemon, http_calls = agent_gateway
    daemon.effects = [
        {
            "text": "raw",
            "structured_output": {"chapters": KEYS},
            "usage": {"input_tokens": 2, "output_tokens": 1},
        },
        *({"text": f"# {key}", "usage": {"input_tokens": 2, "output_tokens": 1}} for key in KEYS),
    ]
    with _agent_start(tmp_path, concurrency=1) as run:
        assert run.execute("plan") == TEXT
        assert run.outcomes["outline"][0].status == "done"
        assert (run.usage.input_tokens, run.usage.output_tokens) == (10, 5)
    assert len(daemon.run_calls) == 5
    assert {call["provider"] for call in daemon.run_calls} == {"codex"}
    assert {call["model"] for call in daemon.run_calls} == {"test-model"}
    assert daemon.run_calls[0]["output_schema"] == Outline.model_json_schema()
    assert daemon.run_calls[0]["system_prompt"] == "Write"
    assert daemon.run_calls[0]["prompt"] == "plan"
    assert daemon.run_calls[1]["prompt"] == "a"
    assert http_calls == []


@pytest.mark.parametrize(
    "code, message",
    [
        ("provider_unavailable", "The Skiplec daemon is not running at http://daemon.test."),
        ("provider_quota_exhausted", "Agent Provider 'codex' exhausted its quota."),
        ("timeout", "Agent Provider 'codex' timed out: run timed out. Retry."),
    ],
)
def test_external_source_failure_stays_on_the_same_source(tmp_path, agent_gateway, code, message):
    daemon, http_calls = agent_gateway
    daemon.effects = [DaemonAgentProviderError(code, message, provider="codex")]
    with _agent_start(tmp_path) as run, pytest.raises(StepFailed, match=message):
        run.execute("plan")
    assert run.outcomes["outline"][0].error == message
    assert len(daemon.run_calls) == 1
    assert daemon.run_calls[0]["provider"] == "codex"
    assert daemon.run_calls[0]["model"] == "test-model"
    assert http_calls == []


def test_external_source_cancellation_reaches_the_daemon(tmp_path, agent_gateway, monkeypatch):
    daemon, http_calls = agent_gateway
    daemon.cancel_aware = True
    stop = threading.Event()
    monkeypatch.setattr(agent_provider_mod, "_TASK_POLL_INTERVAL_SECONDS", 0.05)
    from app.document_parsing.task_service import task_manager

    monkeypatch.setattr(task_manager, "should_stop", lambda task_id: stop.is_set())
    results: list[BaseException] = []

    def execute():
        try:
            with _agent_start(tmp_path, task_id="job", should_stop=lambda: stop.is_set()) as run:
                run.execute("plan")
        except BaseException as exc:  # noqa: BLE001
            results.append(exc)

    thread = threading.Thread(target=execute)
    thread.start()
    deadline = time.monotonic() + 5.0
    while not daemon.run_calls and time.monotonic() < deadline:
        time.sleep(0.01)
    assert daemon.run_calls
    stop.set()
    thread.join(timeout=5.0)
    assert not thread.is_alive()
    assert results and isinstance(results[0], asyncio.CancelledError)
    assert daemon.run_calls[0]["provider"] == "codex"
    assert daemon.run_calls[0]["cancel_event"].is_set()
    assert http_calls == []


def test_external_source_retry_runs_only_missing_steps(tmp_path, agent_gateway):
    daemon, http_calls = agent_gateway
    daemon.effects = [
        {"text": "raw", "structured_output": {"chapters": KEYS}, "usage": {"input_tokens": 1}},
        {"text": "# a", "usage": {"input_tokens": 1}},
        DaemonAgentProviderError("provider_unavailable", "offline", provider="codex"),
        {"text": "# c", "usage": {"input_tokens": 1}},
        {"text": "# d", "usage": {"input_tokens": 1}},
    ]
    with _agent_start(tmp_path, concurrency=1) as run:
        with pytest.raises(StepFailed, match="Chapter b.*offline"):
            run.execute("plan")
        assert [result.status for result in run.outcomes["write"]] == ["done", "failed", "done", "done"]
    assert [call["prompt"] for call in daemon.run_calls] == ["plan", "a", "b", "c", "d"]
    daemon.run_calls.clear()
    daemon.effects = [{"text": "# b", "usage": {"input_tokens": 1}}]
    with _agent_start(tmp_path, concurrency=1) as run:
        assert run.execute("plan") == TEXT
    assert [call["prompt"] for call in daemon.run_calls] == ["b"]
    assert daemon.run_calls[0]["provider"] == "codex"
    assert http_calls == []


def use_recipe(monkeypatch, *steps, exclusive=True, name="test.tools"):
    recipe = Recipe(name, "Test", "test_generation", tuple(steps), exclusive=exclusive)
    monkeypatch.setitem(recipes._recipes, name, recipe)
    return name


def start_recipe(folder, name="test.tools", **options):
    return recipe_run(name, str(folder), replace(OPTIONS, **options))


def fake_agent_env(monkeypatch):
    env = {"GATEWAY_API_KEY": "gateway-token", "GATEWAY_BASE_URL": "http://gateway/v1"}
    monkeypatch.setattr(RecipeRun, "agent_env", lambda self: dict(env))
    return env


def test_tool_call_payload_retry_context_and_failed_run_usage(tmp_path, monkeypatch):
    env = fake_agent_env(monkeypatch)
    contexts = []
    reads = []
    calls = []
    events = []
    failed = AgentBridgeError("429 rate limit", {"usage": {"input_tokens": 3, "output_tokens": 1}})

    def stream(payload, on_event, *, timeout, env, cancel_event):
        calls.append((payload, timeout, env, cancel_event, on_event))
        if len(calls) == 1:
            raise failed
        return {"final_text": "# a", "usage": {"input_tokens": 2, "output_tokens": 4}}

    mock = Mock(side_effect=stream)
    monkeypatch.setattr(runner, "run_agent_stream", mock)

    def read(attempt, output, error):
        reads.append((attempt, output, error))
        if error is not None and "final_text" not in output:
            raise error
        return output["final_text"]

    def context(attempt):
        contexts.append(attempt)
        return {"attempt": attempt}

    tools = AgentTools(("check_length",), context, read, 12, 900, events.append)

    def plan(run):
        return [
            StepCall(
                "a",
                "Chapter a",
                messages("a"),
                lambda text: text,
                FileCheckpoint(run.folder, "a"),
                tools=tools,
            )
        ]

    step = Step("write", "Write", "Write", ("source",), "chapter", plan=plan, attempts=2)
    name = use_recipe(monkeypatch, step)
    with start_recipe(tmp_path, name) as run:
        assert run.execute("x") == "# a"
        outcome = run.outcomes["write"][0]
        assert (outcome.status, outcome.attempts, outcome.replies) == ("done", 2, 1)
        assert outcome.usage == Usage(input_tokens=5, output_tokens=5)
        assert run.usage == outcome.usage
        assert (tmp_path / "a.json").exists()
    assert mock.call_count == 2
    assert contexts == [1, 2]
    assert reads[0][0] == 1 and reads[0][1] is failed.output and reads[0][2] is failed
    assert reads[1][0] == 2 and reads[1][1]["final_text"] == "# a" and reads[1][2] is None
    first, second = calls[0][0], calls[1][0]
    assert first == {
        "system": "Write",
        "messages": [{"role": "user", "content": "a"}],
        "tools": ["check_length"],
        "model": "test-model",
        "effort": "medium",
        "max_turns": 12,
        "tool_context": {"attempt": 1},
    }
    assert second == {**first, "tool_context": {"attempt": 2}}
    assert first["messages"] == second["messages"]
    assert calls[0][1] == 900 and calls[0][2] == env and calls[0][3] is not None


def test_tool_call_read_returns_a_usable_result_from_a_failed_run(tmp_path, monkeypatch):
    fake_agent_env(monkeypatch)
    failed = AgentBridgeError("turn limit", {"final_text": "# partial", "usage": {"input_tokens": 1, "output_tokens": 2}})
    mock = Mock(side_effect=failed)
    monkeypatch.setattr(runner, "run_agent_stream", mock)
    reads = []

    def read(attempt, output, error):
        reads.append((attempt, output, error))
        if error is not None:
            return output["final_text"]
        raise AssertionError("the failed run must be salvaged through read")

    def accept(text):
        if not text.startswith("# "):
            raise ValueError("missing heading")
        return text

    tools = AgentTools(("check_length",), lambda attempt: {}, read, 4, 30)

    def plan(run):
        return [StepCall("a", "Chapter a", messages("a"), accept, tools=tools)]

    step = Step("write", "Write", "Write", ("source",), "chapter", plan=plan, attempts=3)
    name = use_recipe(monkeypatch, step)
    with start_recipe(tmp_path, name) as run:
        assert run.execute("x") == "# partial"
        outcome = run.outcomes["write"][0]
        assert outcome.status == "done" and outcome.attempts == 1
        assert run.usage == Usage(input_tokens=1, output_tokens=2)
        assert outcome.usage == run.usage
    assert mock.call_count == 1
    assert reads == [(1, failed.output, failed)]


def test_tool_call_non_retryable_error_calls_once(tmp_path, monkeypatch):
    fake_agent_env(monkeypatch)
    error = AgentBridgeError("invalid model")
    mock = Mock(side_effect=error)
    monkeypatch.setattr(runner, "run_agent_stream", mock)

    def read(attempt, output, error):
        raise error

    tools = AgentTools(("check_length",), lambda attempt: {}, read, 4, 30)

    def plan(run):
        return [StepCall("a", "Chapter a", messages("a"), lambda text: text, tools=tools)]

    step = Step("write", "Write", "Write", ("source",), "chapter", plan=plan, attempts=3)
    name = use_recipe(monkeypatch, step)
    with start_recipe(tmp_path, name) as run:
        with pytest.raises(StepFailed, match="invalid model"):
            run.execute("x")
        outcome = run.outcomes["write"][0]
        assert outcome.status == "failed"
        assert outcome.attempts == 1
        assert outcome.cause is error
    assert mock.call_count == 1


def test_tool_call_retryable_error_exhausts_attempts_with_bridge_cause(tmp_path, monkeypatch):
    fake_agent_env(monkeypatch)
    error = AgentBridgeError("503 overloaded")
    mock = Mock(side_effect=error)
    monkeypatch.setattr(runner, "run_agent_stream", mock)
    contexts = []

    def read(attempt, output, error):
        raise error

    tools = AgentTools(("check_length",), lambda attempt: contexts.append(attempt) or {}, read, 4, 30)

    def plan(run):
        return [StepCall("a", "Chapter a", messages("a"), lambda text: text, tools=tools)]

    step = Step("write", "Write", "Write", ("source",), "chapter", plan=plan, attempts=3)
    name = use_recipe(monkeypatch, step)
    with start_recipe(tmp_path, name) as run:
        with pytest.raises(StepFailed, match="503 overloaded"):
            run.execute("x")
        outcome = run.outcomes["write"][0]
        assert outcome.status == "failed"
        assert outcome.attempts == 3
        assert outcome.cause is error
    assert mock.call_count == 3
    assert contexts == [1, 2, 3]


def test_tool_call_balance_refusal_stops_the_queue_and_keeps_saved_results(tmp_path, monkeypatch):
    fake_agent_env(monkeypatch)
    refusal = InsufficientBalanceError("balance below zero")
    monkeypatch.setattr(runner.billing, "balance_refusal", lambda clerk_user_id: refusal)
    calls = []

    def stream(payload, on_event, *, timeout, env, cancel_event):
        key = payload["messages"][0]["content"]
        calls.append(key)
        if key == "b":
            raise AgentBridgeError("503 overloaded", {"usage": {"input_tokens": 2, "output_tokens": 0}})
        return {"final_text": f"# {key}", "usage": {"input_tokens": 1, "output_tokens": 1}}

    mock = Mock(side_effect=stream)
    monkeypatch.setattr(runner, "run_agent_stream", mock)
    reads = []

    def read(attempt, output, error):
        reads.append((attempt, error))
        if error is not None:
            raise error
        return output["final_text"]

    tools = AgentTools(("check_length",), lambda attempt: {}, read, 4, 30)

    def plan(run):
        return [
            StepCall(key, f"Chapter {key}", messages(key), lambda text: text, FileCheckpoint(run.folder, key), tools=tools)
            for key in ("a", "b", "c")
        ]

    step = Step("write", "Write", "Write", ("source",), "chapter", plan=plan, attempts=2)
    name = use_recipe(monkeypatch, step)
    with start_recipe(tmp_path, name, concurrency=1) as run:
        with pytest.raises(InsufficientBalanceError) as caught:
            run.execute("x")
        assert caught.value is refusal
        assert run.failed_at == ("write", "b")
        assert run.usage == Usage(input_tokens=3, output_tokens=1)
        assert (tmp_path / "a.json").exists()
        assert not (tmp_path / "b.json").exists()
        assert not (tmp_path / "c.json").exists()
    assert calls == ["a", "b"]
    assert mock.call_count == 2
    assert (reads[0][1] is None) and (reads[1][1] is not None)


def test_tool_call_unreadable_balance_is_an_ordinary_failure(tmp_path, monkeypatch):
    fake_agent_env(monkeypatch)

    def unreadable(clerk_user_id):
        raise OperationalError("select 1", {}, Exception("database down"))

    monkeypatch.setattr(runner.billing, "require_non_negative_balance", unreadable)
    error = AgentBridgeError("invalid output")
    mock = Mock(side_effect=error)
    monkeypatch.setattr(runner, "run_agent_stream", mock)

    def read(attempt, output, error):
        raise error

    tools = AgentTools(("check_length",), lambda attempt: {}, read, 4, 30)

    def plan(run):
        return [StepCall("a", "Chapter a", messages("a"), lambda text: text, tools=tools)]

    step = Step("write", "Write", "Write", ("source",), "chapter", plan=plan, attempts=1)
    name = use_recipe(monkeypatch, step)
    with start_recipe(tmp_path, name, clerk_user_id="user") as run:
        with pytest.raises(StepFailed, match="invalid output"):
            run.execute("x")
        outcome = run.outcomes["write"][0]
        assert outcome.status == "failed"
        assert outcome.cause is error
    assert mock.call_count == 1


def test_tool_call_on_event_business_error_stops_without_retry(tmp_path, monkeypatch):
    fake_agent_env(monkeypatch)
    error = RuntimeError("event handler failed")

    def stream(payload, on_event, *, timeout, env, cancel_event):
        on_event({"event": "draft", "text": "## draft"})
        return {"final_text": "# a", "usage": {}}

    mock = Mock(side_effect=stream)
    monkeypatch.setattr(runner, "run_agent_stream", mock)

    def on_event(event):
        raise error

    tools = AgentTools(("check_length",), lambda attempt: {}, lambda attempt, output, error: output["final_text"], 4, 30, on_event)

    def plan(run):
        return [StepCall("a", "Chapter a", messages("a"), lambda text: text, tools=tools)]

    step = Step("write", "Write", "Write", ("source",), "chapter", plan=plan, attempts=3)
    name = use_recipe(monkeypatch, step)
    with start_recipe(tmp_path, name) as run:
        with pytest.raises(RuntimeError) as caught:
            run.execute("x")
        assert caught.value is error
        assert run.failed_at == ("write", "a")
    assert mock.call_count == 1


@pytest.mark.skipif(shutil.which("node") is None, reason="Node is not available in this runtime")
def test_tool_call_cancellation_kills_the_node_process_and_resumes_remaining(tmp_path, monkeypatch):
    from app.shared import agents_bridge

    fake_agent_env(monkeypatch)
    script = tmp_path / "fake_cli.mjs"
    pid_path = tmp_path / "child.pid"
    calls_path = tmp_path / "calls.txt"
    script.write_text(
        f"""
import fs from 'node:fs';
let raw = '';
for await (const c of process.stdin) raw += c;
const input = JSON.parse(raw);
const key = input.messages[input.messages.length - 1]?.content ?? '';
if (key === 'a') {{
  process.stdout.write(JSON.stringify({{ result: {{ final_text: '# a', steps: [], usage: {{ input_tokens: 1, output_tokens: 1 }} }} }}) + '\\n');
}} else {{
  fs.writeFileSync({json.dumps(str(pid_path))}, String(process.pid));
  process.stdout.write(JSON.stringify({{ event: 'draft', text: '## started' }}) + '\\n');
  setTimeout(() => {{}}, 10000);
}}
""",
        encoding="utf-8",
    )
    monkeypatch.setattr(agents_bridge, "AGENTS_CLI_PATH", script)
    stop = threading.Event()

    def read(attempt, output, error):
        if error is not None:
            raise error
        return output["final_text"]

    tools = AgentTools(
        ("check_length",),
        lambda attempt: {},
        read,
        4,
        30,
        lambda event: stop.set(),
    )

    def plan(run):
        return [
            StepCall(key, f"Chapter {key}", messages(key), lambda text: text, FileCheckpoint(run.folder, key), tools=tools)
            for key in ("a", "b")
        ]

    step = Step("write", "Write", "Write", ("source",), "chapter", plan=plan, attempts=1)
    name = use_recipe(monkeypatch, step)
    with start_recipe(tmp_path, name, concurrency=1, should_stop=stop.is_set) as run:
        started = time.monotonic()
        with pytest.raises(asyncio.CancelledError):
            run.execute("x")
        assert time.monotonic() - started < 5
    child_pid = int(pid_path.read_text())
    with pytest.raises(ProcessLookupError):
        os.kill(child_pid, 0)
    assert (tmp_path / "a.json").exists()
    assert not (tmp_path / "b.json").exists()

    script.write_text(
        f"""
import fs from 'node:fs';
let raw = '';
for await (const c of process.stdin) raw += c;
const input = JSON.parse(raw);
const key = input.messages[input.messages.length - 1]?.content ?? '';
fs.appendFileSync({json.dumps(str(calls_path))}, key + '\\n');
process.stdout.write(JSON.stringify({{ result: {{ final_text: '## ' + key, steps: [], usage: {{ input_tokens: 1, output_tokens: 1 }} }} }}) + '\\n');
""",
        encoding="utf-8",
    )
    with start_recipe(tmp_path, name) as run:
        assert run.execute("x") == ["# a", "## b"]
        assert [outcome.reused for outcome in run.outcomes["write"]] == [True, False]
    assert calls_path.read_text().splitlines() == ["b"]


def test_deadline_caps_call_timeout(tmp_path, monkeypatch):
    mock = Mock(side_effect=answer)
    monkeypatch.setattr(runner, "complete", mock)
    deadline = time.monotonic() + 5
    with start(tmp_path, deadline=deadline) as run:
        run.execute("plan", until="outline")
        assert 0 < mock.call_args.kwargs["timeout"] <= 5
        assert mock.call_args.kwargs["deadline"] == deadline
        assert mock.call_count == 1

    fake_agent_env(monkeypatch)
    seen = []

    def stream(payload, on_event, *, timeout, env, cancel_event):
        seen.append(timeout)
        return {"final_text": "# a", "usage": {}}

    stream_mock = Mock(side_effect=stream)
    monkeypatch.setattr(runner, "run_agent_stream", stream_mock)
    tools = AgentTools(("check_length",), lambda attempt: {}, lambda attempt, output, error: output["final_text"], 4, 900)

    def plan(run):
        return [StepCall("a", "Chapter a", messages("a"), lambda text: text, tools=tools)]

    name = use_recipe(monkeypatch, Step("write", "Write", "Write", ("source",), "chapter", plan=plan))
    with start_recipe(tmp_path, name, deadline=time.monotonic() + 5) as run:
        run.execute("x")
    assert stream_mock.call_count == 1
    assert 0 < seen[0] < 900 and seen[0] <= 5


def test_deadline_caps_agent_run_timeout(tmp_path, agent_gateway):
    daemon, _http_calls = agent_gateway
    daemon.effects = [{"text": "raw", "structured_output": {"chapters": KEYS}, "usage": {"input_tokens": 1}}]
    with _agent_start(tmp_path, deadline=time.monotonic() + 5) as run:
        assert run.execute("plan", until="outline") == KEYS
    assert len(daemon.run_calls) == 1
    assert 0 < daemon.run_calls[0]["timeout_sec"] <= 5


def test_deadline_reports_expired_timeout_and_skips_the_first_step(tmp_path, monkeypatch):
    calls = []
    name = use_recipe(
        monkeypatch,
        Step("one", "One", "One", ("source",), "a", compute=lambda run: calls.append("one") or "a"),
    )
    with start_recipe(tmp_path, name, deadline=time.monotonic() - 1) as run:
        with pytest.raises(RunDeadlineExceeded):
            run.timeout(30)
        with pytest.raises(RunDeadlineExceeded):
            run.execute("x")
        assert run.failed_at == ("one", "")
    assert calls == []


def test_deadline_interrupts_retry_backoff(tmp_path, monkeypatch):
    mock = Mock(side_effect=TimeoutError("offline"))
    monkeypatch.setattr(runner, "complete", mock)
    with start(tmp_path, retry_wait=60, deadline=time.monotonic() + 0.2) as run:
        before = time.monotonic()
        with pytest.raises(RunDeadlineExceeded):
            run.execute("plan")
        assert time.monotonic() - before < 2
        assert run.failed_at == ("outline", "plan")
    assert mock.call_count == 1


def test_deadline_expires_between_steps(tmp_path, monkeypatch):
    calls = []

    def first(run):
        time.sleep(0.25)
        return "one"

    def second(run):
        calls.append("second")
        return "two"

    name = use_recipe(
        monkeypatch,
        Step("one", "One", "One", ("source",), "a", compute=first),
        Step("two", "Two", "Two", ("a",), "b", compute=second),
    )
    with start_recipe(tmp_path, name, deadline=time.monotonic() + 0.1) as run:
        with pytest.raises(RunDeadlineExceeded):
            run.execute("x")
        assert run.failed_at == ("one", "")
        assert set(run.timings) == {"one"}
    assert calls == []


def test_execute_resumes_from_given_and_until(tmp_path, model):
    with start(tmp_path) as run:
        assert run.execute("plan", until="outline") == KEYS
        assert set(run.timings) == {"outline"}
        assert run.execute("plan", given={"outline": KEYS}) == TEXT
        assert run.outcomes["outline"][0].reused
        assert run.usage == USAGE + USAGE + USAGE + USAGE + USAGE
    assert sorted(keys(model)) == ["a", "b", "c", "d", "plan"]


def test_execute_rejects_unknown_steps_and_absent_remaining_steps(tmp_path, model):
    with start(tmp_path) as run:
        with pytest.raises(ValueError, match="Unknown step"):
            run.execute("plan", given={"missing": 1})
        with pytest.raises(ValueError, match="Unknown step"):
            run.execute("plan", until="missing")
        with pytest.raises(ValueError, match="No steps remain"):
            run.execute("plan", given={"join": "done"})
        with pytest.raises(ValueError, match="No steps remain"):
            run.execute("plan", given={"write": []}, until="outline")
    model.assert_not_called()


def test_step_work_asks_multiple_times_and_accumulates_attempts(tmp_path, monkeypatch):
    mock = Mock(side_effect=[("first", USAGE), ("second", USAGE)])
    monkeypatch.setattr(runner, "complete", mock)

    def work(ask):
        first = ask(messages("x"), lambda text: text)
        second = ask(messages("y"), lambda text: text)
        return first + "+" + second

    step = Step(
        "work",
        "Work",
        "Work",
        ("source",),
        "result",
        plan=lambda run: [StepWork("item", "Item", work, "fingerprint", FileCheckpoint(run.folder, "item"))],
    )
    name = use_recipe(monkeypatch, step)
    with start_recipe(tmp_path, name) as run:
        assert run.execute("x") == "first+second"
        outcome = run.outcomes["work"][0]
        assert (outcome.status, outcome.attempts, outcome.value) == ("done", 2, "first+second")
        assert outcome.usage == USAGE + USAGE
        assert outcome.latency_s >= 0
    assert mock.call_count == 2
    assert keys(mock) == ["x", "y"]


def test_step_work_second_question_failure_fails_the_item(tmp_path, monkeypatch):
    mock = Mock(side_effect=[("first", USAGE), TimeoutError("offline"), TimeoutError("offline")])
    monkeypatch.setattr(runner, "complete", mock)

    def work(ask):
        ask(messages("x"), lambda text: text)
        return ask(messages("y"), lambda text: text)

    step = Step(
        "work",
        "Work",
        "Work",
        ("source",),
        "result",
        plan=lambda run: [StepWork("item", "Item", work, "fingerprint")],
        attempts=2,
    )
    name = use_recipe(monkeypatch, step)
    with start_recipe(tmp_path, name) as run:
        with pytest.raises(StepFailed, match="offline"):
            run.execute("x")
        outcome = run.outcomes["work"][0]
        assert outcome.status == "failed"
        assert outcome.attempts == 3
        assert isinstance(outcome.cause, TimeoutError)
    assert mock.call_count == 3
    assert keys(mock) == ["x", "y", "y"]


def test_step_work_checkpoint_hit_skips_work(tmp_path, monkeypatch):
    work = Mock(return_value="fresh")
    complete = Mock()
    monkeypatch.setattr(runner, "complete", complete)
    saved = Outcome("item", "Item", value="saved", fingerprint="fingerprint")
    FileCheckpoint(tmp_path, "item").save(saved)
    step = Step(
        "work",
        "Work",
        "Work",
        ("source",),
        "result",
        plan=lambda run: [
            StepWork("item", "Item", work, "fingerprint", FileCheckpoint(run.folder, "item"))
        ],
    )
    name = use_recipe(monkeypatch, step)
    with start_recipe(tmp_path, name) as run:
        assert run.execute("x") == "saved"
        assert run.outcomes["work"][0].reused
    work.assert_not_called()
    complete.assert_not_called()


def test_step_work_requires_an_exclusive_recipe(tmp_path, monkeypatch):
    work = Mock(return_value="new")
    complete = Mock()
    monkeypatch.setattr(runner, "complete", complete)
    step = Step(
        "work",
        "Work",
        "Work",
        ("source",),
        "result",
        plan=lambda run: [StepWork("item", "Item", work, "fingerprint")],
    )
    name = use_recipe(monkeypatch, step, exclusive=False)
    with start_recipe(tmp_path, name) as run:
        with pytest.raises(RecipeDeclarationError, match="StepWork"):
            run.execute("x")
    work.assert_not_called()
    complete.assert_not_called()


def test_done_runs_once_for_done_reused_and_failed(tmp_path, monkeypatch):
    done = Mock()
    state = {"reply": "bad"}

    def respond(messages, *args, **kwargs):
        return state["reply"], USAGE

    mock = Mock(side_effect=respond)
    monkeypatch.setattr(runner, "complete", mock)

    def accept(text):
        if text != "# ok":
            raise ReplyRejected("bad heading")
        return text

    def plan(run):
        return [
            StepCall("a", "A", messages("a"), accept, FileCheckpoint(run.folder, "a"), done=done)
        ]

    step = Step("write", "Write", "Write", ("source",), "chapter", plan=plan, attempts=1)
    name = use_recipe(monkeypatch, step)
    with start_recipe(tmp_path, name) as run:
        with pytest.raises(StepFailed):
            run.execute("x")
    assert done.call_count == 1
    failed = done.call_args.args[0]
    assert failed.status == "failed" and failed.key == "a"

    state["reply"] = "# ok"
    with start_recipe(tmp_path, name) as run:
        assert run.execute("x") == "# ok"
    assert done.call_count == 2
    assert done.call_args.args[0].status == "done"
    assert not done.call_args.args[0].reused

    with start_recipe(tmp_path, name) as run:
        assert run.execute("x") == "# ok"
        assert run.outcomes["write"][0].reused
    assert done.call_count == 3
    assert done.call_args.args[0].reused
    assert mock.call_count == 2


def test_second_concurrent_run_overlaps_and_reuses_checkpoints(tmp_path, model):
    waiting = threading.Event()
    acquired = threading.Event()

    def second():
        waiting.set()
        with start(tmp_path) as run:
            acquired.set()
            return run.overlapped, run.execute("plan"), run.usage

    with ThreadPoolExecutor(max_workers=1) as pool:
        with start(tmp_path) as run:
            assert run.overlapped is False
            other = pool.submit(second)
            assert waiting.wait(5)
            assert not acquired.wait(0.2)
            assert run.execute("plan") == TEXT
        overlapped, result, usage = other.result(timeout=10)
    assert overlapped is True
    assert result == TEXT
    assert usage == Usage()
    assert sorted(keys(model)) == ["a", "b", "c", "d", "plan"]


def test_business_named_lock_timeout_propagates_once(tmp_path, model, monkeypatch):
    executed = []
    error = NamedLockTimeout("inner")

    def compute(run):
        executed.append("body")
        raise error

    name = use_recipe(
        monkeypatch,
        Step("one", "One", "One", ("source",), "a", compute=compute),
        name="test.lock",
    )
    with start_recipe(tmp_path, name) as run:
        with pytest.raises(NamedLockTimeout) as caught:
            run.execute("x")
        assert caught.value is error
    assert executed == ["body"]
    model.assert_not_called()


def test_recipe_scopes_lock_independently_and_serialize_the_same_scope(tmp_path, monkeypatch):
    parallel_barrier = threading.Barrier(2, timeout=5)

    def parallel(run):
        parallel_barrier.wait()
        return "done"

    parallel_name = use_recipe(
        monkeypatch,
        Step("one", "One", "One", ("source",), "a", compute=parallel),
        name="test.parallel_scope",
    )

    def run_scope(name, scope):
        with recipe_run(name, str(tmp_path), OPTIONS, scope=scope) as run:
            return run.overlapped, run.execute("x")

    with ThreadPoolExecutor(max_workers=2) as pool:
        futures = [pool.submit(run_scope, parallel_name, scope) for scope in ("left", "right")]
        results = [future.result(timeout=10) for future in futures]
    assert results == [(False, "done"), (False, "done")]

    started = threading.Event()
    release = threading.Event()
    active = []
    guard = threading.Lock()

    def serial(run):
        with guard:
            active.append(run.overlapped)
        if not run.overlapped:
            started.set()
            assert release.wait(5)
        return "done"

    serial_name = use_recipe(
        monkeypatch,
        Step("one", "One", "One", ("source",), "a", compute=serial),
        name="test.same_scope",
    )
    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(run_scope, serial_name, "same")
        assert started.wait(5)
        second = pool.submit(run_scope, serial_name, "same")
        time.sleep(0.2)
        assert not second.done()
        release.set()
        assert first.result(timeout=10) == (False, "done")
        assert second.result(timeout=10) == (True, "done")
    assert active == [False, True]


def test_agent_env_validates_caches_and_refreshes(tmp_path, monkeypatch):
    from app.gateway import agent_server, core

    prepare = Mock(return_value=None)
    env = Mock(return_value={"GATEWAY_API_KEY": "gateway-token", "GATEWAY_BASE_URL": "http://gateway/v1"})
    monkeypatch.setattr(core, "prepare_chat", prepare)
    monkeypatch.setattr(agent_server, "agent_env", env)
    monkeypatch.setattr(agent_server, "BINDING_TTL_SECONDS", 3600.0)
    options = replace(
        OPTIONS,
        clerk_user_id="user",
        endpoint="endpoint",
        model="test-model",
        task_id="task",
    )
    with recipe_run(RECIPE.name, str(tmp_path), options) as run:
        first = run.agent_env()
        assert first == {"GATEWAY_API_KEY": "gateway-token", "GATEWAY_BASE_URL": "http://gateway/v1"}
        first["GATEWAY_API_KEY"] = "changed"
        assert run.agent_env()["GATEWAY_API_KEY"] == "gateway-token"
        attribution = CallAttribution(RECIPE.purpose, task_id="task")
        prepare.assert_called_once_with("user", "endpoint", "test-model", attribution=attribution)
        env.assert_called_once_with("user", "endpoint", attribution=attribution, observer=ANY)
        env.return_value = {"GATEWAY_API_KEY": "refreshed", "GATEWAY_BASE_URL": "http://gateway/v1"}
        run._env_at = time.monotonic() - 3600.0
        assert run.agent_env()["GATEWAY_API_KEY"] == "refreshed"
        assert prepare.call_count == 2
        assert env.call_count == 2


def _chat_reply(content: str = "reply", finish_reason: str = "stop") -> dict:
    return {
        "choices": [
            {
                "message": {"role": "assistant", "content": content},
                "finish_reason": finish_reason,
            }
        ],
        "usage": {"prompt_tokens": 2, "completion_tokens": 1},
    }


def _gateway_upstream(monkeypatch, handler) -> None:
    """Send runner model calls through the real gateway protocol to a fake upstream."""

    def new_client(timeout=protocols.REQUEST_TIMEOUT_SECONDS):
        return httpx.Client(
            transport=httpx.MockTransport(handler),
            timeout=timeout,
            follow_redirects=False,
        )

    endpoint = GatewayEndpoint(
        provider_id="test-provider",
        display_name="Test Provider",
        driver="openai_chat",
        protocol="openai_chat",
        base_url="https://api.example.com/v1",
        api_key="sk-test-key",
        model="test-model",
        default_model="test-model",
        model_ids=("test-model",),
    )
    monkeypatch.setattr(protocols, "new_client", new_client)

    def generate_response(**kwargs):
        return protocols.openai_chat_complete(
            endpoint,
            kwargs["messages"],
            call_id="call-test",
            max_tokens=kwargs.get("max_tokens"),
            temperature=kwargs.get("temperature", 0.7),
        )

    monkeypatch.setattr(runner.gpt_handler, "generate_response", generate_response)


def _upstream(monkeypatch, *effects) -> list[dict]:
    """Return the decoded requests the fake upstream received."""
    effects = list(effects)
    requests: list[dict] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(json.loads(request.content))
        effect = effects.pop(0) if len(effects) > 1 else effects[0]
        if isinstance(effect, BaseException):
            raise effect
        if callable(effect):
            return effect(request)
        return httpx.Response(200, json=effect, request=request)

    _gateway_upstream(monkeypatch, handler)
    return requests


def _single_step_recipe(
    monkeypatch, accept, *, attempts: int = 3, name: str = "test.single", correct_replies: bool = True
):
    step = Step(
        "answer",
        "Answer",
        "Ask",
        ("source",),
        "result",
        attempts=attempts,
        max_tokens=None,
        correct_replies=correct_replies,
        plan=lambda run: [StepCall("answer", "Answer", messages("answer"), accept)],
    )
    return use_recipe(monkeypatch, step, name=name)


def test_a_delivered_read_timeout_fails_without_resending(tmp_path, monkeypatch):
    requests = _upstream(monkeypatch, httpx.ReadTimeout("read timed out"))
    name = _single_step_recipe(monkeypatch, lambda text: text)
    with start_recipe(tmp_path, name) as run:
        with pytest.raises(StepFailed, match="Upstream request timed out"):
            run.execute("x")
        outcome = run.outcomes["answer"][0]
        assert (outcome.status, outcome.attempts) == ("failed", 1)
        assert isinstance(outcome.cause, UpstreamTimeoutError)
    assert len(requests) == 1


def test_a_failed_stream_fails_without_resending(tmp_path, monkeypatch):
    requests = _upstream(monkeypatch, httpx.ReadError("stream interrupted"))
    name = _single_step_recipe(monkeypatch, lambda text: text)
    with start_recipe(tmp_path, name) as run:
        with pytest.raises(StepFailed, match="Upstream request failed"):
            run.execute("x")
        outcome = run.outcomes["answer"][0]
        assert (outcome.status, outcome.attempts) == ("failed", 1)
    assert len(requests) == 1


def test_a_connection_timeout_retries_until_success(tmp_path, monkeypatch):
    requests = _upstream(monkeypatch, httpx.ConnectTimeout("connect timed out"), _chat_reply("ok"))
    name = _single_step_recipe(monkeypatch, lambda text: text)
    with start_recipe(tmp_path, name) as run:
        assert run.execute("x") == "ok"
        outcome = run.outcomes["answer"][0]
        assert (outcome.status, outcome.attempts) == ("done", 2)
    assert len(requests) == 2


def test_a_429_rejection_retries_until_success(tmp_path, monkeypatch):
    requests = _upstream(
        monkeypatch,
        lambda request: httpx.Response(429, json={"error": {"message": "slow down"}}, request=request),
        _chat_reply("ok"),
    )
    name = _single_step_recipe(monkeypatch, lambda text: text)
    with start_recipe(tmp_path, name) as run:
        assert run.execute("x") == "ok"
        outcome = run.outcomes["answer"][0]
        assert (outcome.status, outcome.attempts) == ("done", 2)
    assert len(requests) == 2


def test_a_400_rejection_fails_without_resending(tmp_path, monkeypatch):
    requests = _upstream(
        monkeypatch,
        lambda request: httpx.Response(400, json={"error": {"message": "bad request"}}, request=request),
    )
    name = _single_step_recipe(monkeypatch, lambda text: text)
    with start_recipe(tmp_path, name) as run:
        with pytest.raises(StepFailed, match="HTTP 400"):
            run.execute("x")
        outcome = run.outcomes["answer"][0]
        assert (outcome.status, outcome.attempts) == ("failed", 1)
        assert isinstance(outcome.cause, UpstreamError)
        assert outcome.cause.upstream_status == 400
    assert len(requests) == 1


def test_a_504_reply_fails_without_resending(tmp_path, monkeypatch):
    requests = _upstream(
        monkeypatch,
        lambda request: httpx.Response(504, json={"error": {"message": "gateway timeout"}}, request=request),
    )
    name = _single_step_recipe(monkeypatch, lambda text: text)
    with start_recipe(tmp_path, name) as run:
        with pytest.raises(StepFailed, match="HTTP 504"):
            run.execute("x")
        outcome = run.outcomes["answer"][0]
        assert (outcome.status, outcome.attempts) == ("failed", 1)
        assert isinstance(outcome.cause, UpstreamError)
        assert outcome.cause.upstream_status == 504
    assert len(requests) == 1


def test_a_schema_error_gets_one_correction(tmp_path, monkeypatch):
    def accept(text):
        if not text.startswith("# "):
            raise ReplyRejected("missing heading")
        return text

    requests = _upstream(monkeypatch, _chat_reply("bad"), _chat_reply("# ok"))
    name = _single_step_recipe(monkeypatch, accept)
    with start_recipe(tmp_path, name) as run:
        assert run.execute("x") == "# ok"
        outcome = run.outcomes["answer"][0]
        assert (outcome.status, outcome.attempts) == ("done", 2)
    assert len(requests) == 2
    assert requests[1]["messages"][-2] == {"role": "assistant", "content": "bad"}
    assert "missing heading" in requests[1]["messages"][-1]["content"]


@pytest.mark.parametrize(
    ("reply", "problem"),
    [
        (_chat_reply("half", "length"), TRUNCATED),
        (_chat_reply("half", "max_tokens"), TRUNCATED),
        (_chat_reply("half", "content_filter"), REFUSED),
        (_chat_reply("refused", "refusal"), REFUSED),
    ],
)
def test_truncated_and_refused_replies_keep_correcting(tmp_path, monkeypatch, reply, problem):
    requests = _upstream(monkeypatch, reply, _chat_reply("# ok"))
    name = _single_step_recipe(monkeypatch, lambda text: text)
    with start_recipe(tmp_path, name) as run:
        assert run.execute("x") == "# ok"
        outcome = run.outcomes["answer"][0]
        assert (outcome.status, outcome.attempts, outcome.replies) == ("done", 2, 2)
    assert len(requests) == 2
    assert problem in requests[1]["messages"][-1]["content"]


def _accept_with_heading(text):
    if not text.startswith("# "):
        raise ReplyRejected("missing heading")
    return text


@pytest.mark.parametrize(
    ("reply", "accept", "problem"),
    [
        (_chat_reply("half", "length"), lambda text: text, TRUNCATED),
        (_chat_reply("  "), lambda text: text, runner.EMPTY),
        (_chat_reply("bad"), _accept_with_heading, "missing heading"),
    ],
    ids=["truncated", "empty", "accept_rejected"],
)
def test_correct_replies_false_sends_each_rejected_reply_once(tmp_path, monkeypatch, reply, accept, problem):
    requests = _upstream(monkeypatch, reply)
    name = _single_step_recipe(monkeypatch, accept, correct_replies=False)
    with start_recipe(tmp_path, name) as run:
        with pytest.raises(StepFailed):
            run.execute("x")
        outcome = run.outcomes["answer"][0]
        assert (outcome.status, outcome.attempts, outcome.replies) == ("failed", 1, 1)
        assert outcome.rejected and problem in outcome.error
        assert outcome.usage == Usage(input_tokens=2, output_tokens=1)
    assert len(requests) == 1


def test_correct_replies_false_still_retries_network_errors(tmp_path, monkeypatch):
    requests = _upstream(monkeypatch, httpx.ConnectTimeout("connect timed out"))
    name = _single_step_recipe(monkeypatch, lambda text: text, attempts=3, correct_replies=False)
    with start_recipe(tmp_path, name) as run:
        with pytest.raises(StepFailed):
            run.execute("x")
        outcome = run.outcomes["answer"][0]
        assert (outcome.status, outcome.attempts) == ("failed", 3)
    assert len(requests) == 3


@pytest.mark.parametrize(
    ("response", "error_type", "message"),
    [
        ({"error": {"message": "boom"}}, RuntimeError, "The model returned an error"),
        ({"choices": [{"error": {"message": "boom"}, "message": {"content": "x"}, "finish_reason": "stop"}]}, RuntimeError, "The model returned an error"),
        ({"choices": [{"message": {"content": "x"}, "finish_reason": "error"}]}, RuntimeError, "The model returned an error"),
        ({}, runner.NoReply, "no message"),
        ({"choices": [{"message": 1}]}, runner.NoReply, "no message"),
    ],
)
def test_complete_classifies_reply_problems(monkeypatch, response, error_type, message):
    monkeypatch.setattr(runner.gpt_handler, "generate_response", Mock(return_value=response))
    with pytest.raises(error_type, match=message):
        runner.complete(messages("plan"), "test-model", "medium", clerk_user_id="user")


@pytest.mark.parametrize(
    ("response", "cause_type", "message"),
    [
        ({"error": {"message": "boom"}}, RuntimeError, "The model returned an error"),
        ({}, runner.NoReply, "no message"),
    ],
)
def test_upstream_model_failure_does_not_resend(tmp_path, monkeypatch, response, cause_type, message):
    generate = Mock(return_value=response)
    monkeypatch.setattr(runner.gpt_handler, "generate_response", generate)
    name = _single_step_recipe(monkeypatch, lambda text: text, attempts=3)
    with start_recipe(tmp_path, name) as run:
        with pytest.raises(StepFailed, match=message):
            run.execute("x")
        outcome = run.outcomes["answer"][0]
        assert (outcome.status, outcome.attempts) == ("failed", 1)
        assert isinstance(outcome.cause, cause_type)
    assert generate.call_count == 1


def test_cancel_after_a_rejected_reply_sends_no_correction(tmp_path, monkeypatch):
    stop = threading.Event()
    requests: list[dict] = []

    def handler(request: httpx.Request) -> httpx.Response:
        requests.append(json.loads(request.content))
        stop.set()
        return httpx.Response(200, json=_chat_reply("half", "length"), request=request)

    _gateway_upstream(monkeypatch, handler)
    name = _single_step_recipe(monkeypatch, lambda text: text)
    with start_recipe(tmp_path, name, should_stop=stop.is_set) as run:
        with pytest.raises(asyncio.CancelledError):
            run.execute("x")
    assert len(requests) == 1


class _LoopbackPrepared:
    provider_id = "builtin"
    model = "test-model"

    def __init__(self, respond):
        self.respond = respond
        self.calls: list[list[dict]] = []

    def stream(self, messages, **kwargs):
        self.calls.append(messages)
        return self.respond(messages)


def _loopback_agent(monkeypatch, respond):
    """Bind each tool attempt to a fake loopback gateway endpoint."""
    from app.gateway import agent_server, core

    prepared = _LoopbackPrepared(respond)
    monkeypatch.setattr(core, "prepare_chat", lambda *args, **kwargs: prepared)
    monkeypatch.setattr(agent_server, "prepare_chat", lambda *args, **kwargs: prepared)
    monkeypatch.setattr(runner.billing, "balance_refusal", lambda clerk_user_id: None)
    calls: list[tuple[str, int]] = []
    tokens: list[str] = []

    def post(payload, env):
        key = payload["messages"][0]["content"]
        calls.append((key, payload["tool_context"].get("attempt", 0)))
        tokens.append(env["GATEWAY_API_KEY"])
        with httpx.Client(trust_env=False) as client:
            return client.post(
                f"{env['GATEWAY_BASE_URL']}/chat/completions",
                headers={"Authorization": f"Bearer {env['GATEWAY_API_KEY']}"},
                json={"model": "test-model", "messages": payload["messages"], "stream": True},
            )

    return prepared, calls, tokens, post


def _release_tokens(tokens):
    from app.gateway.agent_server import release_agent

    for token in tokens:
        release_agent(token)


def _tool_step(monkeypatch, tools, keys=("a",), *, attempts=3, name="test.loopback_tools"):
    def plan(run):
        return [StepCall(key, f"Chapter {key}", messages(key), lambda text: text, tools=tools) for key in keys]

    step = Step("write", "Write", "Write", ("source",), "chapter", plan=plan, attempts=attempts)
    return use_recipe(monkeypatch, step, name=name)


def _read_from_output(attempt, output, error):
    if error is not None:
        raise error
    return output["final_text"]


def test_a_tool_step_does_not_rerun_after_a_read_timeout(tmp_path, monkeypatch):
    def respond(messages):
        raise UpstreamTimeoutError("Upstream request timed out")
        yield

    prepared, calls, tokens, post = _loopback_agent(monkeypatch, respond)

    def stream(payload, on_event, *, timeout, env, cancel_event):
        post(payload, env)
        raise AgentBridgeError("Agent CLI could not finish: timed out after 30 seconds")

    monkeypatch.setattr(runner, "run_agent_stream", stream)
    tools = AgentTools(("check",), lambda attempt: {"attempt": attempt}, _read_from_output, 4, 30)
    name = _tool_step(monkeypatch, tools)
    try:
        with start_recipe(tmp_path, name, clerk_user_id="clerk_test") as run:
            with pytest.raises(StepFailed, match="timed out"):
                run.execute("x")
            outcome = run.outcomes["write"][0]
            assert (outcome.status, outcome.attempts) == ("failed", 1)
            assert isinstance(outcome.cause, AgentBridgeError)
    finally:
        _release_tokens(tokens)
    assert len(calls) == 1
    assert len(prepared.calls) == 1


def test_a_tool_step_reruns_after_a_429(tmp_path, monkeypatch):
    counts: dict[str, int] = {}

    def respond(messages):
        key = messages[0]["content"]
        counts[key] = counts.get(key, 0) + 1
        if counts[key] == 1:
            raise UpstreamError("rate limited", upstream_status=429)
        yield {"type": "text", "text": f"# {key}"}
        yield {"type": "usage", "usage": {"prompt_tokens": 1, "completion_tokens": 1}}
        yield {"type": "done", "amount": 0.0}

    prepared, calls, tokens, post = _loopback_agent(monkeypatch, respond)
    attempts: dict[str, int] = {}

    def stream(payload, on_event, *, timeout, env, cancel_event):
        key = payload["messages"][0]["content"]
        attempts[key] = attempts.get(key, 0) + 1
        post(payload, env)
        if attempts[key] == 1:
            raise AgentBridgeError("429 rate limit")
        return {"final_text": f"# {key}", "usage": {"input_tokens": 1, "output_tokens": 1}}

    monkeypatch.setattr(runner, "run_agent_stream", stream)
    tools = AgentTools(("check",), lambda attempt: {"attempt": attempt}, _read_from_output, 4, 30)
    name = _tool_step(monkeypatch, tools)
    try:
        with start_recipe(tmp_path, name, clerk_user_id="clerk_test") as run:
            assert run.execute("x") == "# a"
            outcome = run.outcomes["write"][0]
            assert (outcome.status, outcome.attempts) == ("done", 2)
    finally:
        _release_tokens(tokens)
    assert len(calls) == 2
    assert len(prepared.calls) == 2
    assert len({token for token in tokens}) == 2


def test_a_tool_step_stops_after_a_400(tmp_path, monkeypatch):
    def respond(messages):
        raise UpstreamError("bad request", upstream_status=400)
        yield

    prepared, calls, tokens, post = _loopback_agent(monkeypatch, respond)

    def stream(payload, on_event, *, timeout, env, cancel_event):
        post(payload, env)
        raise AgentBridgeError("400 bad request")

    monkeypatch.setattr(runner, "run_agent_stream", stream)
    tools = AgentTools(("check",), lambda attempt: {"attempt": attempt}, _read_from_output, 4, 30)
    name = _tool_step(monkeypatch, tools)
    try:
        with start_recipe(tmp_path, name, clerk_user_id="clerk_test") as run:
            with pytest.raises(StepFailed, match="400 bad request"):
                run.execute("x")
            outcome = run.outcomes["write"][0]
            assert (outcome.status, outcome.attempts) == ("failed", 1)
            assert isinstance(outcome.cause, AgentBridgeError)
    finally:
        _release_tokens(tokens)
    assert len(calls) == 1
    assert len(prepared.calls) == 1


@pytest.mark.parametrize(
    ("reply", "problem"),
    [("half", TRUNCATED), ("  ", runner.EMPTY), ("bad", "missing heading")],
    ids=["truncated", "empty", "accept_rejected"],
)
def test_tool_step_correct_replies_false_sends_each_rejected_reply_once(tmp_path, monkeypatch, reply, problem):
    fake_agent_env(monkeypatch)
    stream = Mock(return_value={"final_text": reply, "usage": {"input_tokens": 2, "output_tokens": 1}})
    monkeypatch.setattr(runner, "run_agent_stream", stream)

    def accept(text):
        if text == "half":
            raise ReplyRejected(TRUNCATED)
        if not text.strip():
            raise ReplyRejected(runner.EMPTY)
        raise ReplyRejected("missing heading")

    tools = AgentTools(("check",), lambda attempt: {}, lambda attempt, output, error: output["final_text"], 4, 30)

    def plan(run):
        return [StepCall("a", "Chapter a", messages("a"), accept, tools=tools)]

    step = Step(
        "write",
        "Write",
        "Write",
        ("source",),
        "chapter",
        plan=plan,
        attempts=3,
        correct_replies=False,
    )
    name = use_recipe(monkeypatch, step, name="test.tool_replies")
    with start_recipe(tmp_path, name) as run:
        with pytest.raises(StepFailed):
            run.execute("x")
        outcome = run.outcomes["write"][0]
        assert (outcome.status, outcome.attempts, outcome.replies) == ("failed", 1, 1)
        assert outcome.rejected and problem in outcome.error
        assert outcome.usage == Usage(input_tokens=2, output_tokens=1)
    assert stream.call_count == 1


def test_concurrent_tool_attempts_keep_their_own_gateway_errors(tmp_path, monkeypatch):
    barrier = threading.Barrier(2, timeout=5)
    counts: dict[str, int] = {}

    def respond(messages):
        key = messages[0]["content"]
        counts[key] = counts.get(key, 0) + 1
        if key == "a":
            raise UpstreamTimeoutError("Upstream request timed out")
        if counts[key] == 1:
            raise UpstreamError("rate limited", upstream_status=429)
        yield {"type": "text", "text": "# b"}
        yield {"type": "usage", "usage": {"prompt_tokens": 1, "completion_tokens": 1}}
        yield {"type": "done", "amount": 0.0}

    prepared, calls, tokens, post = _loopback_agent(monkeypatch, respond)
    seen_keys: set[str] = set()
    lock = threading.Lock()

    def stream(payload, on_event, *, timeout, env, cancel_event):
        key = payload["messages"][0]["content"]
        with lock:
            first = key not in seen_keys
            seen_keys.add(key)
        if first:
            barrier.wait()
        post(payload, env)
        if key == "a":
            raise AgentBridgeError("Agent CLI could not finish: timed out after 30 seconds")
        if first:
            raise AgentBridgeError("429 rate limit")
        return {"final_text": "# b", "usage": {"input_tokens": 1, "output_tokens": 1}}

    monkeypatch.setattr(runner, "run_agent_stream", stream)
    tools = AgentTools(("check",), lambda attempt: {"attempt": attempt}, _read_from_output, 4, 30)
    name = _tool_step(monkeypatch, tools, keys=("a", "b"))
    try:
        with start_recipe(tmp_path, name, clerk_user_id="clerk_test", concurrency=2) as run:
            with pytest.raises(StepFailed, match="Chapter a"):
                run.execute("x")
            outcomes = {outcome.key: outcome for outcome in run.outcomes["write"]}
            assert (outcomes["a"].status, outcomes["a"].attempts) == ("failed", 1)
            assert isinstance(outcomes["a"].cause, AgentBridgeError)
            assert (outcomes["b"].status, outcomes["b"].attempts, outcomes["b"].value) == ("done", 2, "# b")
    finally:
        _release_tokens(tokens)
    assert sorted(key for key, _ in calls) == ["a", "b", "b"]
    assert len(prepared.calls) == 3
