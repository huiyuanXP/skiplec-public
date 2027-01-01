"""Exercise real PostgreSQL leases, Node pipes, gateway bindings and SSE."""

import asyncio
import fcntl
import json
import signal
import threading
import time
from dataclasses import replace
from unittest.mock import Mock

import pytest
from fastapi import HTTPException
from sqlalchemy.exc import OperationalError

from app.agent_sessions import kinds, node_process, routes, runtime, store
from app.agent_sessions.kinds import TurnPlan, TurnRejected, TurnTool
from app.auth.dependencies import get_current_user_id
from app.auth.local_mode import ensure_local_user
from app.core.config import settings
from app.gateway import agent_server
from app.gateway.billing import CallAttribution
from app.gateway.errors import GatewayError
from app.gateway.protocols import StreamAbort
from app.kernel import operations as ops
from app.main import app
from app.persistence.sql_transaction import SqlTransaction

PREFIX = "/api/agent/turns"
REAL_CLI = node_process.CLI
SCRIPT = """
const lines = require('node:readline').createInterface({input: process.stdin})
const send = obj => console.log(JSON.stringify(obj))
const text = delta => send({event:'text', delta})
lines.once('line', line => {
    const {model, gateway, tools, mcp} = JSON.parse(line)
    if (!gateway.token || process.env.GATEWAY_API_KEY || process.env.SECRET_KEY) process.exit(2)
    if (tools.length && !mcp.token) process.exit(3)
    if (model.id === 'limit') return send({event:'error',kind:'turn_limit'})
    if (model.id === 'empty') return send({event:'result'})
    if (model.id === 'thinking') return send({event:'result',stop_reason:'length'})
    if (model.id === 'continue-first' || model.id === 'continue-second') {
        const draft = model.id === 'continue-first' ? '第一稿' : '第二稿'
        text(draft)
        send({event:'step',step:{id:'n',kind:'note',text:draft}})
        send({event:'step',step:{id:'t',kind:'tool',status:'running'}})
        send({event:'step',step:{id:'t',kind:'tool',status:'done'}})
        text(draft)
        return send({event:'result',stop_reason:'stop'})
    }
    text('草稿')
    if (model.id === 'hold') return
    if (model.id === 'kill') return setTimeout(() => process.kill(process.pid, 'SIGKILL'), 30)
    send({event:'step',step:{id:'n',kind:'note',text:'草稿'}})
    send({event:'step',step:{id:'t',kind:'tool',status:'running'}})
    send({event:'step',step:{id:'t',kind:'tool',status:'done'}})
    text('答')
    text('案')
    send({event:'result',stop_reason:'length'})
})
lines.on('line', line => {
    if (!['hold', 'kill'].includes(JSON.parse(line).model.id)) process.stdout.write('', () => process.exit(0))
})
"""


class FakeKind:
    name = "fake"

    def __init__(self):
        self.prepared = []
        self.saved = []

    def prepare(self, turn):
        self.prepared.append(turn.id)
        model = turn.request["model"]
        if model == "reject":
            raise TurnRejected("Rejected", error_kind="blocked")
        return TurnPlan(
            system="system",
            messages=[{"role": "user", "content": "hello"}],
            endpoint_id=None,
            model=model,
            accepts_images=False,
            max_tokens=256,
            temperature=0.7,
            max_turns=4,
            max_tool_result_chars=2000,
            max_context_chars=10000,
            attribution=CallAttribution("chat"),
            meta={"sources": ["a"]},
            tools=[TurnTool("read", "Read", "source.document_context", {})] if model == "tools" else [],
            workspaces=frozenset({"workspace"}),
        )

    def failure(self, error):
        if isinstance(error, GatewayError):
            return TurnRejected("Model failed", client_error=False)
        return None

    def finish(self, turn, plan, outcome, live):
        return replace(outcome, meta={**outcome.meta, "title": "title"}) if live() else outcome

    def save(self, tx, turn, outcome):
        assert tx.query("SELECT status FROM agent_turns WHERE id=:id", {"id": turn.id})[0]["status"] == outcome.status
        self.saved.append(outcome)


@pytest.fixture
def kind(monkeypatch, tmp_path):
    cli = tmp_path / "session.cjs"
    cli.write_text(SCRIPT)
    monkeypatch.setattr(node_process, "CLI", cli)
    monkeypatch.setattr(runtime, "_drain_deadline", float("inf"))
    monkeypatch.setattr(runtime, "HEARTBEAT_SECONDS", 0.2)
    monkeypatch.setattr(runtime, "TURN_SECONDS", 8)
    monkeypatch.setattr(runtime, "RETRY_SECONDS", 4)
    fake = FakeKind()
    fake.user = ensure_local_user().clerk_user_id
    monkeypatch.setitem(app.dependency_overrides, get_current_user_id, lambda: fake.user)
    monkeypatch.setitem(kinds._kinds, fake.name, fake)
    yield fake
    runtime._shutdown()
    assert not runtime._owned
    with store.transaction() as tx:
        tx.execute("DELETE FROM agent_turns", {})


def start(kind, model="normal", key="t", owner=None):
    return store.start(
        turn_id=key,
        session_id=key,
        clerk_user_id=kind.user,
        conversation_id=None,
        kind=kind.name,
        provider="pi",
        request={"model": model},
        owner=owner or runtime.owner_id(),
    )[0]


def wait_for(predicate):
    deadline = time.monotonic() + 6
    while not predicate():
        assert time.monotonic() < deadline
        time.sleep(0.01)


def read(client, after=0):
    response = client.get(f"{PREFIX}/t/events?after={after}")
    assert response.headers["cache-control"] == "no-cache"
    assert response.headers["x-accel-buffering"] == "no"
    return [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith("data: ")]


def test_complete_reconnect_and_replay(kind, client):
    assert client.post(f"{PREFIX}/warm").status_code == 204
    turn = start(kind)
    runtime.run_turn(turn.id, turn.owner)
    first = read(client)
    assert first == read(client)
    assert first[2:] == read(client, after=2)
    assert [item["seq"] for item in first[:-1]] == list(range(1, len(first)))
    assert first[0]["event"] == {"type": "meta", "sources": ["a"]}
    assert first[1]["event"]["delta"] == "草稿"
    assert first[-1]["status"] == "completed"
    assert first[-1]["result"] == store.get("t").result
    (saved,) = kind.saved
    assert saved.meta == {"sources": ["a"], "title": "title"}
    assert saved.output_truncated and saved.content == "答案"
    assert saved.steps == [
        {"id": "n", "kind": "note", "text": "草稿"},
        {"id": "t", "kind": "tool", "status": "done"},
    ]


@pytest.mark.parametrize("failure", [True, False])
def test_real_pi_cli_against_gateway(kind, monkeypatch, failure):
    monkeypatch.setattr(node_process, "CLI", REAL_CLI)
    prepared = Mock(model="gpt-4o-mini")
    prepared.stream.side_effect = lambda *a, **kw: (
        event
        for event in [
            {"type": "text", "text": "hello"},
            {"type": "finish", "finish_reason": "stop"},
            {"type": "usage", "usage": {"prompt_tokens": 5, "completion_tokens": 1}},
            {"type": "done", "amount": 0.25},
        ]
    )
    prepare = Mock(return_value=prepared, side_effect=GatewayError("upstream") if failure else None)
    monkeypatch.setattr(agent_server, "prepare_chat", prepare)
    turn = start(kind, "gpt-4o-mini")
    runtime.run_turn(turn.id, turn.owner)
    prepare.assert_called_once()
    (saved,) = kind.saved
    if failure:
        assert saved.status == "failed" and saved.error == "Model failed" and not saved.client_error
    else:
        assert saved.status == "completed" and saved.content == "hello"
        assert saved.usage == {"prompt_tokens": 5, "completion_tokens": 1, "cost": 0.25}


@pytest.mark.parametrize(
    ("model", "message"),
    [
        ("reject", "Rejected"),
        ("kill", runtime.GENERIC),
        ("limit", runtime.TURN_LIMIT),
        ("empty", runtime.EMPTY),
        ("thinking", runtime.THINKING),
    ],
)
def test_failure_keeps_partial_content(kind, model, message):
    turn = start(kind, model)
    runtime.run_turn(turn.id, turn.owner)
    (saved,) = kind.saved
    assert saved.status == "failed" and saved.error == message
    assert saved.client_error == (model == "reject")
    assert saved.content == ("草稿" if model == "kill" else "")


def test_stop_cancels_stream_and_queued_turns(kind, monkeypatch, client):
    monkeypatch.setattr(settings, "AGENT_MAX_PROCESSES", 1)
    runtime.dispatch_turn(start(kind, "hold"))
    wait_for(lambda: len(store.read_events("t", 0)) == 2)
    run = runtime._owned["t"]
    stream = StreamAbort()
    run.opened(stream)
    runtime.dispatch_turn(start(kind, key="b"))
    unassigned, _ = store.start(
        turn_id="c",
        session_id="c",
        clerk_user_id=kind.user,
        conversation_id=None,
        kind=kind.name,
        provider="pi",
        request={"model": "normal"},
    )
    runtime.dispatch_turn(unassigned)
    assert store.get("c").owner == runtime.owner_id()
    runtime.dispatch_turn(start(kind, key="d"))
    assert store.get("b").status == "queued"
    assert client.post(f"{PREFIX}/b/stop").json()["status"] == "stopped"
    for _ in range(2):
        assert client.post(f"{PREFIX}/t/stop").json()["status"] == "stopped"
    assert stream.aborted
    late = StreamAbort()
    run.opened(late)
    assert late.aborted
    with pytest.raises(GatewayError) as error:
        run.authorize()
    assert error.value.status_code == 409
    wait_for(lambda: not runtime._owned)
    assert store.get("t").result["content"] == "草稿"
    assert kind.prepared == ["t", "c", "d"]
    assert store.get("t").status == store.get("b").status == "stopped"


def unavailable():
    return OperationalError("query", {}, RuntimeError("database asleep"))


def test_outage_keeps_reading_and_retries_ambiguous_writes(kind, monkeypatch):
    append, settle = store.append_events, store.settle
    finished = threading.Event()
    attempts = []
    settlements = []

    def flaky_append(turn_id, owner, events):
        attempts.append(len(events))
        if not finished.is_set():
            raise unavailable()
        return append(turn_id, owner, events)

    def flaky_settle(*args, **kwargs):
        settlements.append(True)
        if len(settlements) == 1:
            raise unavailable()
        return settle(*args, **kwargs)

    def finish(turn, plan, outcome, live):
        assert outcome.content == "答案"
        finished.set()
        return outcome

    monkeypatch.setattr(kind, "finish", finish)
    monkeypatch.setattr(store, "append_events", flaky_append)
    monkeypatch.setattr(store, "settle", flaky_settle)
    turn = start(kind)
    runtime.run_turn(turn.id, turn.owner)
    assert finished.is_set() and len(settlements) == 2
    assert attempts[0] == 1 and attempts[-1] > 4
    assert kinds.replay(event for _, event in store.read_events(turn.id, 0)).content == "答案"
    assert store.get(turn.id).result["content"] == "答案"


def age(turn):
    with store.transaction() as tx:
        tx.execute(
            """UPDATE agent_turns SET created_at = CURRENT_TIMESTAMP - INTERVAL '60 seconds',
            heartbeat_at = CURRENT_TIMESTAMP - INTERVAL '60 seconds' WHERE id = :id""",
            {"id": turn.id},
        )


def test_expiry_and_recovery_before_settlement(kind, monkeypatch):
    def expire(turn, plan, outcome, live):
        age(turn)
        runtime.settle_expired(turn)
        assert store.get(turn.id).lost
        return outcome

    # Hold renewals throughout the deliberately expired snapshot.
    monkeypatch.setattr(store, "heartbeat", lambda ids, owner: set(ids))
    monkeypatch.setattr(kind, "finish", expire)
    turn = start(kind)
    runtime.run_turn(turn.id, turn.owner)
    assert [result.status for result in kind.saved] == ["failed", "completed"]
    assert kind.saved[0].error == runtime.INTERRUPTED
    assert store.get(turn.id).result["content"] == "答案"


def test_observer_accumulates_and_refuses_remote_stop(kind, monkeypatch):
    turn = start(kind)
    store.claim(turn.id, turn.owner)
    observer = runtime._Run(turn.id, turn.owner)
    observer.authorize()
    observer.finished({"prompt_tokens": 5}, 0.1, None)
    observer.finished({"completion_tokens": 6}, 0.2, None)
    observer.finished(None, None, GatewayError("error"))
    assert observer.usage == {"prompt_tokens": 5, "completion_tokens": 6, "cost": 0.3}
    assert observer.error.message == "error"
    with monkeypatch.context() as patch:
        patch.setattr(runtime, "AUTH_SECONDS", 0.01)
        patch.setattr(store, "heartbeat", Mock(side_effect=unavailable()))
        with pytest.raises(GatewayError) as error:
            observer.authorize()
        assert error.value.status_code == 503
    runtime.stop_turn(turn.id, kind.user)
    with pytest.raises(GatewayError) as error:
        observer.authorize()
    assert error.value.status_code == 409


def test_recover_dead_and_missing_workers_only(kind, tmp_path, monkeypatch):
    monkeypatch.setattr(runtime, "_lock_path", lambda owner: tmp_path / owner)
    for owner in ("api:live", "api:dead", "api:missing", "other:worker"):
        start(kind, key=owner, owner=owner)
    runtime._lock_path("api:dead").touch()
    with runtime._lock_path("api:live").open("w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        runtime._recover()
    assert store.get("api:live").active and store.get("other:worker").active
    for key in ("api:dead", "api:missing"):
        assert store.get(key).result["error"] == runtime.INTERRUPTED
        assert not store.get(key).lost


def test_drain_preserves_running_content_and_chains_signal(kind, client):
    original = signal.getsignal(signal.SIGTERM)
    handler = Mock()
    signal.signal(signal.SIGTERM, handler)
    try:
        with runtime.lifespan():
            runtime.dispatch_turn(start(kind, "hold"))
            wait_for(lambda: len(store.read_events("t", 0)) == 2)
            signal.raise_signal(signal.SIGTERM)
            handler.assert_called_once()
            assert runtime.draining()
            with pytest.raises(HTTPException) as error:
                runtime.dispatch_turn(start(kind, key="new"))
            assert error.value.status_code == 503
            last = read(client)[-1]
            assert last["status"] == "failed" and last["result"]["error"] == runtime.INTERRUPTED
            assert last["result"]["content"] == "草稿"
        assert signal.getsignal(signal.SIGTERM) is handler
    finally:
        signal.signal(signal.SIGTERM, original)


def test_timeout_stops_silent_child(kind, monkeypatch):
    monkeypatch.setattr(runtime, "TURN_SECONDS", 0.6)
    turn = start(kind, "hold")
    runtime.run_turn(turn.id, turn.owner)
    assert store.get(turn.id).status == "failed"
    assert store.get(turn.id).result["content"] == "草稿"


def test_account_isolation_and_database_resuming(kind, client, monkeypatch):
    start(kind)
    monkeypatch.setitem(app.dependency_overrides, get_current_user_id, lambda: "other")
    assert client.get(f"{PREFIX}/t/events").status_code == 404
    assert client.post(f"{PREFIX}/t/stop").status_code == 404
    assert store.get("t").active
    monkeypatch.setattr(store, "get", Mock(side_effect=unavailable()))
    for response in (client.get(f"{PREFIX}/t/events"), client.post(f"{PREFIX}/t/stop")):
        assert response.status_code == 503 and response.headers["retry-after"] == "2"


def test_session_input_uses_registered_tool_schema(kind):
    plan = kind.prepare(start(kind, "tools"))
    gateway = {"GATEWAY_BASE_URL": "http://gateway", "GATEWAY_API_KEY": "key"}
    (tool,) = node_process.session_input(plan, gateway, "ephemeral")["tools"]
    op = ops._registry["source.document_context"]
    assert tool["operation"] == op.name
    assert tool["description"] == op.description
    assert tool["input_schema"] == op.input.model_json_schema()


def test_subscribers_report_a_lost_turn_after_the_stale_grace(kind, monkeypatch):
    turn = start(kind)
    age(turn)
    monkeypatch.setattr(routes, "STALE_GRACE_SECONDS", 0.15)
    monkeypatch.setattr(routes, "PING_SECONDS", 0.05)

    async def subscribe():
        return [line async for line in routes._stream(turn, 0)]

    lines = asyncio.run(asyncio.wait_for(subscribe(), timeout=3))
    assert ": ping\n\n" in lines
    assert json.loads(lines[-1][6:])["lost"]


@pytest.mark.parametrize("registered", [True, False])
def test_tools_use_ephemeral_token_and_revoke_after_exit(kind, monkeypatch, registered):
    if not registered:
        monkeypatch.delitem(ops._registry, "source.document_context")
    issue = Mock(return_value=Mock(token="ephemeral", record=Mock(id="token-id")))
    revoke = Mock()
    monkeypatch.setattr(runtime.access_tokens, "issue_session_token", issue)
    monkeypatch.setattr(runtime.access_tokens, "end_session_token", revoke)
    monkeypatch.setattr(runtime, "current_user_for_id", lambda uid: kind.user)
    turn = start(kind, "tools")
    runtime.run_turn(turn.id, turn.owner)
    assert store.get(turn.id).status == ("completed" if registered else "failed")
    assert issue.call_args.kwargs["workspaces"] == {"workspace"}
    assert issue.call_args.kwargs["turn_id"] == turn.id
    revoke.assert_called_once_with("token-id")


def test_two_live_readers_and_disconnect(kind):
    turn = start(kind, "hold")

    async def watch():
        left, right = routes._stream(turn, 0), routes._stream(turn, 0)
        assert await anext(left) == await anext(right) == routes._data(type="status", status="queued")
        runtime.dispatch_turn(turn)

        async def through_text(stream):
            received = []
            async for line in stream:
                item = json.loads(line[6:])
                if "event" in item:
                    received.append(item)
                    if item["event"]["type"] == "text":
                        break
            return received

        first, other = await asyncio.gather(through_text(left), through_text(right))
        assert first == other
        await left.aclose()
        assert store.get(turn.id).active
        await asyncio.to_thread(runtime.stop_turn, turn.id, kind.user)
        resumed = routes._stream(turn, first[-1]["seq"])
        assert [line async for line in right] == [line async for line in resumed]

    asyncio.run(asyncio.wait_for(watch(), timeout=6))


def test_idle_spare_is_unique_and_expires(kind, monkeypatch):
    monkeypatch.setattr(node_process, "IDLE_SECONDS", 0.2)
    node_process.prewarm()
    child = node_process._spare[0].process
    node_process.prewarm()
    assert child is node_process._spare[0].process
    wait_for(lambda: child.poll() is not None)
    assert node_process._spare is None


def test_backend_selection(kind, monkeypatch):
    monkeypatch.setattr(settings, "AGENT_TURN_BACKEND", "unknown")
    with pytest.raises(ValueError, match="backend"):
        runtime.dispatch_turn(start(kind))


def test_claim_recovers_a_lost_queue_lease(kind):
    turn = start(kind)
    age(turn)
    runtime.settle_expired(turn)
    assert store.get(turn.id).lost
    runtime.run_turn(turn.id, turn.owner)
    assert store.get(turn.id).status == "completed"


def test_stop_aborts_real_gateway_stream_and_blocks_more_calls(kind, monkeypatch):
    monkeypatch.setattr(node_process, "CLI", REAL_CLI)
    aborted = threading.Event()

    def stream(*args, abort, **kwargs):
        yield {"type": "text", "text": "started"}
        if abort._aborted.wait(5):
            aborted.set()
        raise GatewayError("stream interrupted")

    prepared = Mock(model="gpt-4o-mini")
    prepared.stream.side_effect = stream
    prepare = Mock(return_value=prepared)
    monkeypatch.setattr(agent_server, "prepare_chat", prepare)
    turn = start(kind, "gpt-4o-mini")
    runtime.dispatch_turn(turn)
    wait_for(lambda: len(store.read_events(turn.id, 0)) == 2)
    observer = runtime._owned[turn.id]
    assert runtime.stop_turn(turn.id, kind.user).status == "stopped"
    assert aborted.wait(2)
    with pytest.raises(GatewayError) as exc:
        observer.authorize()
    assert exc.value.status_code == 409
    wait_for(lambda: not runtime._owned)
    assert store.get(turn.id).result["content"] == "started"
    prepare.assert_called_once()


def test_shutdown_leaves_an_unclaimed_plugin_turn_queued(kind, monkeypatch):
    turn, _ = store.start(
        turn_id="handoff",
        session_id="handoff",
        conversation_id=None,
        clerk_user_id=kind.user,
        kind="plugin",
        provider="pi",
        request={"plugin_id": "sample-kit"},
        owner=None,
    )
    query = SqlTransaction.query
    triggered = []

    def query_then_drain(tx, sql, parameters=None):
        rows = query(tx, sql, parameters)
        if not triggered and "UPDATE agent_turns SET owner = :owner" in sql:
            triggered.append(True)
            runtime.begin_drain()
        return rows

    monkeypatch.setattr(SqlTransaction, "query", query_then_drain)
    with runtime.lifespan():
        runtime.dispatch_turn(turn)
        assert runtime.draining()
        current = store.get(turn.id)
        assert (current.status, current.owner) == ("queued", None)
        assert current == turn
    assert triggered


def test_duplicate_run_prepares_the_model_once(kind):
    turn = start(kind)
    runtime.run_turn(turn.id, turn.owner)
    assert store.get(turn.id).status == "completed"
    runtime.run_turn(turn.id, turn.owner)
    assert kind.prepared == ["t"]
    already_running = start(kind, key="other")
    store.claim(already_running.id, already_running.owner)
    runtime.run_turn(already_running.id, already_running.owner)
    assert kind.prepared == ["t"]


def test_continuation_resets_and_keeps_save_error(kind, monkeypatch, client):
    gateway_calls = []
    finish_calls = []

    def agent_env(clerk_user_id, provider_id=None, *, attribution, observer=None):
        index = len(gateway_calls)
        gateway_calls.append(clerk_user_id)
        observer.finished(
            {"prompt_tokens": 5 + 2 * index, "completion_tokens": 1 + index},
            0.25 + 0.25 * index,
            None,
        )
        return {"GATEWAY_BASE_URL": "http://gateway", "GATEWAY_API_KEY": "key"}

    def finish(turn, plan, outcome, live):
        finish_calls.append(plan)
        if len(finish_calls) == 1:
            return replace(plan, model="continue-second", context={"round": 2})
        return replace(outcome, save_error="disk full")

    monkeypatch.setattr(agent_server, "agent_env", agent_env)
    monkeypatch.setattr(kind, "finish", finish)
    turn = start(kind, "continue-first")
    runtime.run_turn(turn.id, turn.owner)
    assert kind.prepared == [turn.id]
    assert len(finish_calls) == 2 and finish_calls[1].context == {"round": 2}
    assert len(kind.saved) == 1 and len(gateway_calls) == 2
    saved = kind.saved[0]
    assert saved.status == "completed" and saved.save_error == "disk full"
    assert saved.content == "第二稿"
    assert saved.usage == {"prompt_tokens": 12, "completion_tokens": 3, "cost": 0.75}
    stored = store.get(turn.id)
    assert stored.result["content"] == "第二稿"
    assert stored.result["save_error"] == "disk full"
    events = read(client)
    resets = [item for item in events if item.get("event", {}).get("type") == "reset"]
    assert len(resets) == 1
    prefix = f"{resets[0]['seq']}:"
    assert {step["id"] for step in saved.steps} == {"n", "t", prefix + "n", prefix + "t"}
    assert [step["text"] for step in saved.steps if step["kind"] == "note"] == ["第一稿", "第二稿"]
    assert events[-1]["result"]["save_error"] == "disk full"


def test_stop_during_finish_does_not_start_the_next_plan(kind, monkeypatch):
    gateway_calls = []
    acquired = []
    finishes = []
    acquire = node_process.acquire

    def track_acquire():
        node = acquire()
        acquired.append(node)
        return node

    def agent_env(clerk_user_id, provider_id=None, *, attribution, observer=None):
        gateway_calls.append(clerk_user_id)
        return {"GATEWAY_BASE_URL": "http://gateway", "GATEWAY_API_KEY": "key"}

    def finish(turn, plan, outcome, live):
        finishes.append(plan)
        if len(finishes) == 1:
            # Another worker's user stop lands while finish is still running.
            assert store.settle(turn.id, "stopped", {}, by="user")
            return replace(plan, model="continue-second", context={"round": 2})
        return outcome

    monkeypatch.setattr(node_process, "acquire", track_acquire)
    monkeypatch.setattr(agent_server, "agent_env", agent_env)
    monkeypatch.setattr(kind, "finish", finish)
    turn = start(kind)
    runtime.run_turn(turn.id, turn.owner)
    assert store.get(turn.id).status == "stopped"
    assert len(gateway_calls) == 1 and len(acquired) == 1 and len(finishes) == 1


def test_stopping_continuation_terminates_its_node_child(kind, monkeypatch):
    acquired = []
    acquire = node_process.acquire

    def track_acquire():
        node = acquire()
        acquired.append(node)
        return node

    def finish(turn, plan, outcome, live):
        return replace(plan, model="hold", context={"round": 2})

    monkeypatch.setattr(node_process, "acquire", track_acquire)
    monkeypatch.setattr(kind, "finish", finish)
    turn = start(kind)
    runtime.dispatch_turn(turn)
    wait_for(lambda: len(acquired) == 2)
    assert runtime.stop_turn(turn.id, kind.user).status == "stopped"
    wait_for(lambda: acquired[1].process.poll() is not None)
    wait_for(lambda: turn.id not in runtime._owned)
