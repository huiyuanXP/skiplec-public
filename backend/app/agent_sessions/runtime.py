"""In-process turn dispatch, leases and transactional settlement."""

from __future__ import annotations

import asyncio
import fcntl
import os
import queue
import signal
import tempfile
import threading
import time
from collections import defaultdict, deque
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import asdict, replace
from datetime import timedelta
from pathlib import Path
from typing import Any, Literal, TypeVar
from uuid import uuid4

from fastapi import HTTPException

from app.agent_sessions import external, node_process, store
from app.agent_sessions.kinds import TurnKind, TurnOutcome, TurnPlan, TurnRejected, replay, turn_kind
from app.auth import access_tokens
from app.auth.dependencies import current_user_for_id
from app.core.config import settings
from app.gateway import agent_server
from app.gateway.billing import token_usage
from app.gateway.errors import GatewayError
from app.gateway.protocols import StreamAbort
from app.kernel import plugin_registry
from app.llm.model_source import agent_provider_id
from app.persistence import outage
from app.persistence.locking import named_lock
from app.shared.logger import get_logger

logger = get_logger(__name__)
HEARTBEAT_SECONDS = 5.0
TURN_SECONDS = 1800.0
BATCH_SECONDS = 0.08
AUTH_SECONDS = 45.0
RETRY_SECONDS = 600.0
DRAIN_SECONDS = 5.0
INTERRUPTED = "The server stopped while writing this reply. Retry to continue."
GENERIC = "An error occurred while generating the response."
TURN_LIMIT = "The model used too many tool turns without answering. Try again or pick another model."
EMPTY = "The model returned an empty reply. Try again or pick another model."
THINKING = "The model used the whole output limit thinking and wrote no visible reply. Pick a model that thinks less, or retry."
T = TypeVar("T")
By = Literal["owner", "user", "expiry", "restart"]


def _log(action: str, exc: Exception, turn_id: str = "") -> None:
    logger.error(
        "Agent turn operation failed",
        extra={
            "event_domain": "agent",
            "event_action": action,
            "event_outcome": "failure",
            "fields": {"turn_id": turn_id, "error_type": type(exc).__name__},
        },
    )


def _retry(job: Callable[[], T], seconds: float, cancelled: threading.Event | None = None) -> T:
    deadline = time.monotonic() + seconds
    delay = 0.1
    wake = cancelled or threading.Event()
    while True:
        try:
            return job()
        except Exception as exc:
            remaining = min(deadline, _drain_deadline) - time.monotonic()
            if not outage.is_database_outage(exc) or remaining <= 0 or wake.wait(min(delay, remaining)):
                raise
            delay = min(delay * 2, 2.0)


_listeners: dict[str, set[tuple[asyncio.AbstractEventLoop, asyncio.Event]]] = defaultdict(set)
_listener_lock = threading.Lock()


@contextmanager
def subscribe(turn_id: str) -> Iterator[asyncio.Event]:
    listener = asyncio.get_running_loop(), asyncio.Event()
    with _listener_lock:
        _listeners[turn_id].add(listener)
    try:
        yield listener[1]
    finally:
        with _listener_lock:
            _listeners[turn_id].remove(listener)
            if not _listeners[turn_id]:
                del _listeners[turn_id]


def _notify(turn_id: str) -> None:
    with _listener_lock:
        for loop, event in _listeners.get(turn_id, ()):
            if not loop.is_closed():
                loop.call_soon_threadsafe(event.set)


def _settle(turn: store.Turn, outcome: TurnOutcome, by: By) -> bool:
    kind = turn_kind(turn.kind)
    result = {key: value for key, value in asdict(outcome).items() if value is not None}
    return store.settle(
        turn.id,
        outcome.status,
        result,
        by=by,
        owner=turn.owner,
        write=lambda tx, updated: kind.save(tx, updated, outcome),
    )


def _saved_events(turn_id: str) -> Iterator[dict[str, Any]]:
    after = 0
    while batch := store.read_events(turn_id, after):
        yield from (event for _, event in batch)
        after = batch[-1][0]


def _settle_saved(turn: store.Turn, by: By) -> None:
    # Lock the row append_events renews, so the snapshot includes every committed delta at stop.
    with named_lock(f"agent-turn:{turn.id}"), store.transaction() as tx:
        rows = tx.query(
            "SELECT owner FROM agent_turns WHERE id = :id AND clerk_user_id = :user FOR UPDATE",
            {"id": turn.id, "user": turn.clerk_user_id},
        )
        if not rows or (by == "restart" and rows[0]["owner"] != turn.owner):
            return
        partial = replay(_saved_events(turn.id))
        outcome = (
            replace(partial, status="stopped") if by == "user" else replace(partial, status="failed", error=INTERRUPTED)
        )
        _settle(turn, outcome, by)
    _notify(turn.id)


def settle_expired(turn: store.Turn) -> None:
    _settle_saved(turn, "expiry")


def stop_turn(turn_id: str, clerk_user_id: str) -> store.Turn | None:
    turn = store.get(turn_id, clerk_user_id)
    if turn is None or not turn.active:
        return turn
    _settle_saved(turn, "user")
    with _condition:
        run = _owned.get(turn_id)
    if run:
        run.cancel()
    return store.get(turn_id, clerk_user_id)


class _Run:
    """One lease shared by the scheduler, Node producer and gateway callbacks."""

    def __init__(self, turn_id: str, owner: str):
        self.id = turn_id
        self.owner = owner
        self.cancelled = threading.Event()
        self.abort: StreamAbort | None = None
        self.node: node_process.Node | external.ExternalAgent | None = None
        self.used_node = False
        self.usage: dict[str, Any] | None = None
        self.external_usage_seen = False
        self.error: GatewayError | None = None
        self.output: queue.Queue[dict[str, Any] | TurnOutcome | TurnPlan | Exception] = queue.Queue()

    def cancel(self) -> None:
        self.cancelled.set()
        abort, node = self.abort, self.node
        if abort:
            abort.abort()
        if node:
            node.terminate()

    def authorize(self) -> None:
        def valid() -> bool:
            return self.id in store.heartbeat([self.id], self.owner)

        if not self.cancelled.is_set() and not draining():
            try:
                if _retry(valid, AUTH_SECONDS, self.cancelled) and not self.cancelled.is_set() and not draining():
                    return
            except Exception as exc:
                _log("authorize", exc, self.id)
                if not self.cancelled.is_set():
                    raise GatewayError("Turn authorization unavailable", status_code=503) from exc
        self.cancelled.set()
        raise GatewayError("Turn is no longer active", status_code=409)

    def live(self) -> bool:
        try:
            self.authorize()
            return True
        except GatewayError:
            return False

    def opened(self, abort: StreamAbort) -> None:
        self.abort = abort
        if self.cancelled.is_set() or draining():
            abort.abort()

    def finished(self, usage: dict[str, Any] | None, amount: float | None, error: GatewayError | None) -> None:
        abort, self.abort = self.abort, None
        if error:
            self.error = error
            return
        if abort and abort.aborted:
            return
        tokens = token_usage(usage)
        if self.usage is None:
            self.usage = {"prompt_tokens": 0, "completion_tokens": 0, "cost": 0.0}
        self.usage["prompt_tokens"] += tokens.prompt_tokens
        self.usage["completion_tokens"] += tokens.output_tokens
        self.usage["cost"] = round(self.usage["cost"] + (amount or 0.0), 6)

    def _record_external_usage(self, usage: dict[str, Any] | None) -> None:
        if not self.external_usage_seen:
            self.external_usage_seen = True
            self.usage = usage
        elif self.usage is None or usage is None:
            self.usage = None
        else:
            self.usage = {
                "prompt_tokens": self.usage["prompt_tokens"] + usage["prompt_tokens"],
                "completion_tokens": self.usage["completion_tokens"] + usage["completion_tokens"],
                "cost": round(self.usage["cost"] + usage["cost"], 6),
            }

    def produce(self, turn: store.Turn, kind: TurnKind, plan: TurnPlan | None = None) -> None:
        token = None
        gateway = None
        node = None
        agent = None
        try:
            if plan is None:
                plan = kind.prepare(turn)
            if self.cancelled.is_set() or draining():
                return
            self.output.put({**plan.meta, "type": "meta"})
            if plan.tools:
                user = current_user_for_id(turn.clerk_user_id)
                if user is None:
                    raise TurnRejected("Account unavailable")
                token = access_tokens.issue_session_token(
                    user,
                    turn_id=self.id,
                    workspaces=plan.workspaces,
                    ttl=timedelta(seconds=TURN_SECONDS),
                    scopes=access_tokens.SESSION_SCOPES if plan.scopes is None else plan.scopes,
                    write_tier=plan.write_tier,
                )
            if agent_provider_id(plan.endpoint_id) is not None:
                self.authorize()
                if self.cancelled.is_set() or draining():
                    return
                agent = self.node = external.ExternalAgent(
                    turn.clerk_user_id,
                    plan,
                    token.token if token else None,
                    self.output.put,
                    time.monotonic() + TURN_SECONDS - 30,
                )
                if self.cancelled.is_set() or draining():
                    return
                usage = agent.run()
                if self.error:
                    raise self.error
                self._record_external_usage(usage)
                self.output.put({"type": "result", "plan": plan, "length": False})
                return
            gateway = agent_server.agent_env(
                turn.clerk_user_id, plan.endpoint_id, attribution=plan.attribution, observer=self
            )
            if self.cancelled.is_set() or draining():
                return
            node = self.node = node_process.acquire()
            self.used_node = True
            if self.cancelled.is_set() or draining():
                return
            payload = node_process.session_input(plan, gateway, token.token if token else None)
            for event in node.events(payload):
                name = event.pop("event")
                if name in ("text", "step"):
                    self.output.put({**event, "type": name})
                elif name == "error":
                    if event.get("kind") == "turn_limit":
                        raise TurnRejected(TURN_LIMIT, client_error=False)
                    raise self.error or RuntimeError("Agent run failed")
                elif name == "result":
                    if self.error:
                        raise self.error
                    self.output.put({"type": "result", "plan": plan, "length": event.get("stop_reason") == "length"})
                else:
                    raise ValueError("Unknown agent event")
        except Exception as exc:
            self.output.put(exc)
        finally:
            if gateway:
                agent_server.release_agent(gateway["GATEWAY_API_KEY"])
            if node:
                if self.node is node:
                    self.node = None
                try:
                    node.close()
                except OSError as exc:
                    _log("reap_node", exc, self.id)
            if agent and self.node is agent:
                self.node = None
            if token:
                token_id = token.record.id
                try:
                    outage.settle(lambda: access_tokens.end_session_token(token_id), "end agent session")
                except Exception as exc:
                    _log("end_session", exc, self.id)

    def finish(self, turn: store.Turn, kind: TurnKind, result: dict[str, Any], outcome: TurnOutcome) -> None:
        try:
            self.output.put(kind.finish(turn, result["plan"], outcome, self.live))
        except Exception as exc:
            self.output.put(exc)


def _background(target: Callable[..., Any], *args: Any) -> threading.Thread:
    worker = threading.Thread(target=target, args=args, name=f"agent-{target.__name__}", daemon=True)
    worker.start()
    return worker


class _Events:
    """Keep the complete answer in memory and persist numbered, immutable batches."""

    def __init__(self, run: _Run):
        self.run = run
        self.events: list[dict[str, Any]] = []
        self.saved = 0
        self.pending: list[str] = []
        self.first = True
        self.step_prefix = ""
        self.flush_at = float("inf")
        self.retry_at = 0.0
        self.delay = 0.1

    def add(self, event: dict[str, Any]) -> None:
        if event["type"] == "text":
            self.pending.append(event["delta"])
            self.flush_at = min(self.flush_at, time.monotonic() + (0 if self.first else BATCH_SECONDS))
            self.first = False
        else:
            self._merge()
            if event["type"] == "reset":
                self.first = True
                # Node numbers notes from one in each session. Keep step updates local to that session.
                self.step_prefix = f"{len(self.events) + 1}:"
            elif event["type"] == "step" and self.step_prefix:
                step = event["step"]
                event = {**event, "step": {**step, "id": self.step_prefix + step["id"]}}
            self.events.append(event)
            self.flush_at = 0

    def _merge(self) -> None:
        if self.pending:
            self.events.append({"type": "text", "delta": "".join(self.pending)})
            self.pending.clear()

    def flush(self, *, final: bool = False) -> None:
        self._merge()
        if self.saved == len(self.events):
            return
        batch = list(enumerate(self.events[self.saved :], self.saved + 1))

        def append() -> bool:
            return store.append_events(self.run.id, self.run.owner, batch)

        try:
            accepted = _retry(append, RETRY_SECONDS) if final else append()
        except Exception as exc:
            if final or not outage.is_database_outage(exc):
                raise
            self.retry_at = time.monotonic() + self.delay
            self.delay = min(self.delay * 2, 2)
            return
        if not accepted:
            self.run.cancel()
            return
        self.delay = 0.1
        self.saved = len(self.events)
        self.flush_at = float("inf")
        _notify(self.run.id)

    def outcome(self) -> TurnOutcome:
        self._merge()
        return replace(replay(self.events), usage=self.run.usage.copy() if self.run.usage else None)


def _failed(kind: TurnKind, partial: TurnOutcome, error: Exception, turn_id: str) -> TurnOutcome:
    if isinstance(error, TurnRejected):
        rejection = error
    else:
        _log("execute", error, turn_id)
        rejection = kind.failure(error) or TurnRejected(GENERIC, client_error=False)
    return replace(
        partial,
        status="failed",
        error=str(rejection),
        error_kind=rejection.error_kind,
        client_error=rejection.client_error,
    )


def _generate(turn: store.Turn, run: _Run, events: _Events, kind: TurnKind) -> TurnOutcome:
    deadline = time.monotonic() + TURN_SECONDS
    continuation: TurnPlan | None = None
    producer = _background(run.produce, turn, kind)
    try:
        while not run.cancelled.is_set() and not draining() and time.monotonic() < deadline:
            due = max(events.flush_at, events.retry_at)
            if time.monotonic() >= due:
                events.flush()
                continue
            # Committing reset verifies ownership even if another worker stopped the turn during finish.
            if continuation is not None and events.saved == len(events.events):
                producer = _background(run.produce, turn, kind, continuation)
                continuation = None
            try:
                item = run.output.get(timeout=max(0, min(0.1, min(deadline, due) - time.monotonic())))
            except queue.Empty:
                continue
            if isinstance(item, Exception):
                raise item
            if isinstance(item, TurnOutcome):
                return item
            if isinstance(item, TurnPlan):
                events.add({"type": "reset"})
                continuation = item
                continue
            if item["type"] == "result":
                outcome = replace(events.outcome(), output_truncated=item["length"])
                if not outcome.content.strip():
                    return replace(outcome, status="failed", error=THINKING if item["length"] else EMPTY)
                _background(run.finish, turn, kind, item, outcome)
            else:
                events.add(item)
        run.cancel()
        producer.join(timeout=0.5)
        while not run.output.empty():
            item = run.output.get_nowait()
            if isinstance(item, dict) and item["type"] in ("text", "step", "meta"):
                events.add(item)
        if not draining() and time.monotonic() >= deadline:
            _log("timeout", TimeoutError(), run.id)
        return replace(events.outcome(), status="failed", error=INTERRUPTED if draining() else GENERIC)
    except Exception as exc:
        return _failed(kind, events.outcome(), exc, turn.id)
    finally:
        run.cancel()
        producer.join(timeout=0.5)


def _execute(run: _Run) -> None:
    claimed = False

    def claim() -> store.Turn | None:
        nonlocal claimed
        with named_lock(f"agent-turn:{run.id}"):
            current = store.get(run.id)
            if current and current.owner == run.owner:
                # A lease may have expired before the next batch heartbeat.
                if current.lost:
                    store.heartbeat([run.id], run.owner)
                    current = store.get(run.id)
                # A retry after losing the commit acknowledgement can resume this invocation's claim.
                if claimed and current and current.status == "running":
                    return current
            turn = store.claim(run.id, run.owner)
            claimed = turn is not None
            return turn

    turn = _retry(claim, RETRY_SECONDS, run.cancelled)
    if turn is None:
        return
    with _condition:
        if run.id not in _owned:
            _track(run)
    _notify(turn.id)
    events = _Events(run)
    try:
        if draining():
            _settle_saved(turn, "owner")
            return
        outcome = _generate(turn, run, events, turn_kind(turn.kind))
        events.flush(final=True)
        if draining():
            outcome = replace(events.outcome(), status="failed", error=INTERRUPTED)
        _retry(lambda: _settle(turn, outcome, "owner"), RETRY_SECONDS)
        _notify(turn.id)
    finally:
        if run.used_node and not draining():
            try:
                node_process.prewarm()
            except OSError as exc:
                _log("prewarm", exc, run.id)


_condition = threading.Condition()
_owned: dict[str, _Run] = {}
_waiting: deque[_Run] = deque()
_workers = 0
_heart: threading.Thread | None = None
_drain_deadline = float("inf")
_serving = False


def serving() -> bool:
    return _serving


def draining() -> bool:
    return _drain_deadline != float("inf")


def _heartbeat() -> None:
    while True:
        with _condition:
            _condition.wait_for(lambda: bool(_owned))
            groups: dict[str, list[_Run]] = defaultdict(list)
            for run in _owned.values():
                groups[run.owner].append(run)
        for owner, runs in groups.items():
            try:
                renewed = store.heartbeat([run.id for run in runs], owner)
                for run in runs:
                    if run.id not in renewed:
                        run.cancel()
            except Exception as exc:
                _log("heartbeat", exc)
        time.sleep(HEARTBEAT_SECONDS)


def _track(run: _Run) -> None:
    global _heart
    _owned[run.id] = run
    if _heart is None:
        _heart = _background(_heartbeat)
    _condition.notify_all()


def run_turn(turn_id: str, owner: str) -> None:
    """Run a queued turn synchronously in an API worker or a dedicated runner."""
    _run_tracked(_Run(turn_id, owner))


def _run_tracked(run: _Run) -> None:
    try:
        if not run.cancelled.is_set():
            _execute(run)
    finally:
        with _condition:
            if _owned.get(run.id) is run:
                del _owned[run.id]
                _condition.notify_all()


def _worker() -> None:
    global _workers
    while True:
        with _condition:
            if not _waiting:
                _workers -= 1
                return
            run = _waiting.popleft()
        try:
            _run_tracked(run)
        except Exception as exc:
            _log("worker", exc, run.id)


def dispatch_turn(turn: store.Turn) -> None:
    global _workers
    if settings.AGENT_TURN_BACKEND != "inprocess":
        raise ValueError(f"Unknown Agent turn backend: {settings.AGENT_TURN_BACKEND}")
    owner = turn.owner
    handoff = owner is None and turn.kind == "plugin"
    if owner is None:
        if handoff and (draining() or not serving()):
            return
        owner = owner_id()
        # A caller using store.start's default owner still needs a renewable lease while queued.
        with store.transaction() as tx:
            rows = tx.query(
                """UPDATE agent_turns SET owner = :owner, heartbeat_at = CURRENT_TIMESTAMP
                WHERE id = :id AND status = 'queued' AND owner IS NULL RETURNING id""",
                {"owner": owner, "id": turn.id},
            )
        if not rows:
            return
        turn = replace(turn, owner=owner)
    with _condition:
        if turn.id in _owned:
            return
        if not draining() and (not handoff or serving()):
            run = _Run(turn.id, owner)
            _track(run)
            _waiting.append(run)
            if _workers < settings.AGENT_MAX_PROCESSES:
                _workers += 1
                _background(_worker)
            return
    if handoff:
        # Shutdown can start while the ownership update is in flight.
        with store.transaction() as tx:
            tx.execute(
                """UPDATE agent_turns SET owner = NULL, heartbeat_at = NULL
                WHERE id = :id AND status = 'queued' AND owner = :owner""",
                {"id": turn.id, "owner": owner},
            )
        return
    _settle_saved(turn, "owner")
    raise HTTPException(503, "Server is shutting down")


_owner = ""
_owner_fd: int | None = None


def _lock_path(owner: str) -> Path:
    return Path(tempfile.gettempdir()) / f"skiplec-agent-{owner}.lock"


def owner_id() -> str:
    global _owner, _owner_fd
    with _condition:
        if _owner_fd is None:
            _owner = f"{settings.AGENT_RUNNER_NAME}:{uuid4()}"
            _owner_fd = os.open(_lock_path(_owner), os.O_CREAT | os.O_EXCL | os.O_RDWR, 0o600)
            fcntl.flock(_owner_fd, fcntl.LOCK_EX)
        return _owner


def _alive(owner: str) -> bool:
    try:
        with _lock_path(owner).open("rb") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        return True
    except FileNotFoundError:
        return False
    return False


def _recover() -> None:
    for turn in store.unfinished(f"{settings.AGENT_RUNNER_NAME}:"):
        if turn.owner and not _alive(turn.owner):
            _settle_saved(turn, "restart")


def _recover_worker() -> None:
    try:
        _retry(_recover, RETRY_SECONDS)
    except Exception as exc:
        _log("restart", exc)


def _poll_plugin_turns(stop: threading.Event) -> None:
    while not stop.wait(1.0) and not draining():
        try:
            turns = store.pending_plugin_turns()
        except Exception as exc:
            _log("poll_plugin_turns", exc)
            continue
        for turn in turns:
            if stop.is_set() or draining():
                return
            try:
                dispatch_turn(turn)
            except Exception as exc:
                _log("dispatch_plugin_turn", exc, turn.id)


def begin_drain() -> None:
    global _drain_deadline
    if not draining():
        _drain_deadline = time.monotonic() + DRAIN_SECONDS


def drain_remaining() -> float:
    return max(0.0, _drain_deadline - time.monotonic())


def _shutdown() -> None:
    global _owner_fd
    begin_drain()
    node_process.close_idle()
    with _condition:
        _condition.wait_for(lambda: not _owned, timeout=drain_remaining())
        if _owner_fd is not None:
            _lock_path(_owner).unlink(missing_ok=True)
            os.close(_owner_fd)
            _owner_fd = None


@contextmanager
def lifespan() -> Iterator[None]:
    global _drain_deadline, _serving
    original_deadline = _drain_deadline
    _drain_deadline = float("inf")
    owner_id()
    previous: dict[int, Any] = {}

    def on_signal(signum: int, frame: Any) -> None:
        # Uvicorn waits for active SSE responses before invoking lifespan shutdown.
        begin_drain()
        original = previous[signum]
        if callable(original):
            original(signum, frame)

    if threading.current_thread() is threading.main_thread():
        for sig in (signal.SIGINT, signal.SIGTERM):
            previous[sig] = signal.getsignal(sig)
            signal.signal(sig, on_signal)
    _background(_recover_worker)
    stop = threading.Event()
    poller = _background(_poll_plugin_turns, stop) if plugin_registry.list_plugins() else None
    try:
        _serving = True
        yield
    finally:
        _serving = False
        stop.set()
        if poller:
            poller.join(timeout=1.0)
        _shutdown()
        _drain_deadline = original_deadline
        for number, handler in previous.items():
            signal.signal(number, handler)
