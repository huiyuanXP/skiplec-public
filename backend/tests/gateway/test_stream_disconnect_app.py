"""Real-app disconnect regression tests for gateway compatibility streams."""

from __future__ import annotations

import socket
import socketserver
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from unittest.mock import Mock

import httpx
import pytest
import uvicorn
from sqlmodel import Session, select

from app.billing.token_service import TokenService
from app.core.config import settings
from app.core.db import engine
from app.core.db_models import AuthUser, PlatformProviderConfig, TokenTransaction, UsageEvent
from app.gateway import agent_server, billing
from app.gateway import core as gateway_core
from app.gateway import endpoints as gateway_endpoints
from app.gateway import protocols as gateway_protocols
from app.gateway import routes as gateway_routes
from app.main import app


class _LogRecorder:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._records: list[dict] = []

    def _record(self, level: str, message: str, *args, **kwargs) -> None:
        with self._lock:
            self._records.append(
                {
                    "level": level,
                    "message": message,
                    "extra": kwargs.get("extra") or {},
                }
            )

    def info(self, message: str, *args, **kwargs) -> None:
        self._record("info", message, *args, **kwargs)

    def error(self, message: str, *args, **kwargs) -> None:
        self._record("error", message, *args, **kwargs)

    def warning(self, message: str, *args, **kwargs) -> None:
        self._record("warning", message, *args, **kwargs)

    def snapshot(self) -> list[dict]:
        with self._lock:
            return list(self._records)


class _ThreadingTCPServer(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True
    block_on_close = False


class _DisconnectUpstreamServer(_ThreadingTCPServer):
    def __init__(self, server_address: tuple[str, int]) -> None:
        super().__init__(server_address, _DisconnectUpstreamHandler)
        self.connected = threading.Event()
        self.upstream_closed = threading.Event()


def _read_request(conn: socket.socket) -> bool:
    data = b""
    while b"\r\n\r\n" not in data:
        chunk = conn.recv(65536)
        if not chunk:
            return False
        data += chunk
    head, rest = data.split(b"\r\n\r\n", 1)
    length = 0
    for line in head.split(b"\r\n")[1:]:
        if line.lower().startswith(b"content-length:"):
            try:
                length = int(line.split(b":", 1)[1].strip())
            except ValueError:
                length = 0
    while len(rest) < length:
        chunk = conn.recv(65536)
        if not chunk:
            break
        rest += chunk
    return True


class _DisconnectUpstreamHandler(socketserver.BaseRequestHandler):
    def handle(self) -> None:
        conn = self.request
        conn.settimeout(5)
        if not _read_request(conn):
            return
        payload = b'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'
        conn.sendall(
            b"HTTP/1.1 200 OK\r\n"
            b"Content-Type: text/event-stream\r\n"
            b"Transfer-Encoding: chunked\r\n"
            b"Connection: close\r\n\r\n" + f"{len(payload):x}\r\n".encode("ascii") + payload + b"\r\n"
        )
        server = self.server
        assert isinstance(server, _DisconnectUpstreamServer)
        server.connected.set()
        try:
            while True:
                data = conn.recv(1024)
                if not data:
                    server.upstream_closed.set()
                    return
        except TimeoutError:
            return
        except OSError:
            server.upstream_closed.set()


class _CompletedUpstreamHandler(socketserver.BaseRequestHandler):
    response = (
        b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n"
        b'{"choices":[{"message":{"role":"assistant","content":"hello"}}],'
        b'"usage":{"prompt_tokens":5,"completion_tokens":2}}'
    )

    def handle(self) -> None:
        if _read_request(self.request):
            self.request.sendall(self.response)


@pytest.fixture
def gateway_log_recorder(monkeypatch):
    recorder = _LogRecorder()
    for module in (gateway_core, gateway_protocols, gateway_routes, billing):
        monkeypatch.setattr(module, "logger", recorder)
    return recorder


@pytest.fixture
def disconnect_upstream():
    server = _DisconnectUpstreamServer(("127.0.0.1", 0))
    thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
    thread.start()
    try:
        yield server
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)


@pytest.fixture
def live_gateway_server():
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    sock.bind(("127.0.0.1", 0))
    sock.listen(128)
    port = sock.getsockname()[1]
    config = uvicorn.Config(app, log_level="warning", lifespan="off", access_log=False)
    server = uvicorn.Server(config)
    thread = threading.Thread(target=server.run, kwargs={"sockets": [sock]}, daemon=True)
    thread.start()
    deadline = time.monotonic() + 10
    while not server.started and thread.is_alive() and time.monotonic() < deadline:
        time.sleep(0.02)
    assert server.started, "uvicorn did not start the gateway app"
    try:
        yield port
    finally:
        server.should_exit = True
        thread.join(timeout=10)
        sock.close()


@pytest.fixture
def live_gateway_provider(configured_platform_provider, disconnect_upstream, monkeypatch):
    monkeypatch.setattr(
        gateway_endpoints,
        "validate_provider_base_url",
        lambda base_url: base_url,
    )
    host, port = disconnect_upstream.server_address
    with Session(engine) as session:
        row = session.get(PlatformProviderConfig, 1)
        assert row is not None
        row.base_url = f"http://{host}:{port}/v1"
        session.add(row)
        session.commit()
    return disconnect_upstream


def _clerk_id(username: str) -> str:
    return f"clerk_{username}"


def _set_balance(clerk_id: str, balance: float) -> None:
    with Session(engine) as session:
        user = session.exec(select(AuthUser).where(AuthUser.clerk_user_id == clerk_id)).first()
        assert user is not None
        user.token_balance = balance
        session.add(user)
        session.commit()


def _ledger(clerk_id: str) -> list[TokenTransaction]:
    with Session(engine) as session:
        return list(session.exec(select(TokenTransaction).where(TokenTransaction.clerk_user_id == clerk_id)).all())


def _clear_ledger(clerk_id: str) -> None:
    with Session(engine) as session:
        for row in session.exec(select(TokenTransaction).where(TokenTransaction.clerk_user_id == clerk_id)).all():
            session.delete(row)
        session.commit()


@pytest.fixture(autouse=True)
def _clean_live_gateway_ledger(request):
    if "created_test_user" not in request.fixturenames:
        yield
        return
    clerk_id = _clerk_id(request.getfixturevalue("created_test_user"))
    _clear_ledger(clerk_id)
    yield
    _clear_ledger(clerk_id)


def _wait_for_settlement(clerk_id: str, timeout: float = 5.0) -> list[TokenTransaction]:
    deadline = time.monotonic() + timeout
    rows = _ledger(clerk_id)
    while time.monotonic() < deadline:
        rows = _ledger(clerk_id)
        if rows and rows[0].transaction_type == "gateway_compat":
            return rows
        time.sleep(0.05)
    return rows


def _wait_for_cancelled_log(recorder: _LogRecorder, call_id: str, timeout: float = 5.0) -> list[dict]:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        matches = [
            record
            for record in recorder.snapshot()
            if record["extra"].get("event_outcome") == "cancelled"
            and record["extra"].get("fields", {}).get("call_id") == call_id
        ]
        if matches:
            return matches
        time.sleep(0.05)
    return []


DISCONNECT_CASES = [
    pytest.param(
        "/api/gateway/v1/chat/completions",
        {
            "model": "gpt-4o-mini",
            "stream": True,
            "max_tokens": 32,
            "messages": [{"role": "user", "content": "hi"}],
        },
        id="chat_completions",
    ),
    pytest.param(
        "/api/gateway/v1/messages",
        {
            "model": "gpt-4o-mini",
            "stream": True,
            "max_tokens": 32,
            "messages": [{"role": "user", "content": "hi"}],
        },
        id="messages",
    ),
]


@pytest.fixture
def live_client(created_test_user, mock_user_token, live_gateway_server):
    _set_balance(_clerk_id(created_test_user), 100.0)
    with httpx.Client(
        base_url=f"http://127.0.0.1:{live_gateway_server}",
        cookies={settings.AUTH_COOKIE_NAME: mock_user_token},
        timeout=10,
    ) as client:
        yield client


@contextmanager
def _block_call(monkeypatch, target, name, replacement=None):
    entered = threading.Event()
    release = threading.Event()
    original = replacement or getattr(target, name)

    def blocked(*args, **kwargs):
        entered.set()
        assert release.wait(10), "test did not release the blocked call"
        return original(*args, **kwargs)

    monkeypatch.setattr(target, name, blocked)
    try:
        yield entered
    finally:
        release.set()


def _assert_healthy(client):
    start = time.monotonic()
    assert client.get("/api/health", timeout=2).status_code == 200
    assert time.monotonic() - start < 2


def _post_while_blocked(client, block, path, **kwargs):
    with ThreadPoolExecutor(max_workers=1) as pool:
        with block as entered:
            pending = pool.submit(client.post, path, **kwargs)
            assert entered.wait(5), "request never reached the blocking call"
            _assert_healthy(client)
        response = pending.result(timeout=5)
        assert response.status_code == 200, response.text
        return response


def _assert_compat_settlement(clerk_id, call_id, status):
    rows = _wait_for_settlement(clerk_id)
    assert len(rows) == 1
    row = rows[0]
    assert row.transaction_type == "gateway_compat"
    assert row.idempotency_key == f"gateway_compat:{call_id}"
    events = _wait_for_usage_events(clerk_id)
    assert [(event.call_id, event.status) for event in events] == [(call_id, status)]
    return row


@pytest.mark.parametrize(("path", "body"), DISCONNECT_CASES[:1])
def test_non_streaming_billing_keeps_app_responsive(
    created_test_user, live_client, live_gateway_provider, monkeypatch, path, body
):
    live_gateway_provider.RequestHandlerClass = _CompletedUpstreamHandler
    response = _post_while_blocked(
        live_client, _block_call(monkeypatch, TokenService, "record_usage"), path, json={**body, "stream": False}
    )
    _assert_compat_settlement(_clerk_id(created_test_user), response.headers["x-skiplec-call-id"], "success")


@pytest.mark.parametrize(("path", "body"), DISCONNECT_CASES)
def test_real_app_disconnect_settles_emitted_output_and_closes_upstream(
    created_test_user,
    live_client,
    live_gateway_provider,
    gateway_log_recorder,
    monkeypatch,
    path,
    body,
):
    clerk_id = _clerk_id(created_test_user)
    with _block_call(monkeypatch, TokenService, "record_usage") as entered:
        with live_client.stream("POST", path, json=body) as response:
            assert response.status_code == 200
            call_id = response.headers["x-skiplec-call-id"]
            assert any("partial" in line for line in response.iter_lines())

        assert live_gateway_provider.connected.wait(2), "gateway never reached the upstream server"
        assert live_gateway_provider.upstream_closed.wait(2), "gateway left the upstream connection open"
        assert entered.wait(5), "disconnect never reached settlement"
        _assert_healthy(live_client)

    row = _assert_compat_settlement(clerk_id, call_id, "cancelled")
    assert row.prompt_tokens is not None and row.prompt_tokens > 0
    assert row.completion_tokens == billing.estimate_output_tokens(len("partial"))
    assert float(row.amount) < 0

    cancelled = _wait_for_cancelled_log(gateway_log_recorder, call_id)
    records = gateway_log_recorder.snapshot()
    assert len(cancelled) == 1, records
    assert cancelled[0]["level"] == "info"
    assert cancelled[0]["extra"]["event_action"] == "gateway_chat_stream"
    assert not [record for record in records if record["level"] == "error"], records
    assert not [record for record in records if record["extra"].get("event_outcome") == "failure"], records


class _EmittingUpstreamHandler(socketserver.BaseRequestHandler):
    """Keep streaming deltas, as a model that is still generating does."""

    def handle(self) -> None:
        conn = self.request
        conn.settimeout(5)
        if not _read_request(conn):
            return
        payload = b'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'
        chunk = f"{len(payload):x}\r\n".encode("ascii") + payload + b"\r\n"
        server = self.server
        assert isinstance(server, _DisconnectUpstreamServer)
        deadline = time.monotonic() + 8
        try:
            conn.sendall(
                b"HTTP/1.1 200 OK\r\n"
                b"Content-Type: text/event-stream\r\n"
                b"Transfer-Encoding: chunked\r\n"
                b"Connection: close\r\n\r\n"
            )
            while time.monotonic() < deadline:
                conn.sendall(chunk)
                time.sleep(0.05)
        except OSError:
            server.upstream_closed.set()


def _wait_for_usage_events(clerk_id: str, timeout: float = 5.0) -> list[UsageEvent]:
    deadline = time.monotonic() + timeout
    while True:
        with Session(engine) as session:
            rows = list(session.exec(select(UsageEvent).where(UsageEvent.clerk_user_id == clerk_id)).all())
        if rows or time.monotonic() >= deadline:
            return rows
        time.sleep(0.05)


@pytest.mark.parametrize("stop", ["abort", "client_disconnect"])
def test_agent_stops_silent_upstream_and_records_one_cancellation(created_test_user, live_gateway_provider, stop):
    clerk_id = _clerk_id(created_test_user)
    _set_balance(clerk_id, 100.0)
    observer = Mock()
    finished = threading.Event()
    observer.finished.side_effect = lambda *args: finished.set()
    env = agent_server.agent_env(clerk_id, attribution=billing.CallAttribution("chat"), observer=observer)
    body = {"model": "gpt-4o-mini", "messages": [{"role": "user", "content": "hi"}], "stream": True}
    try:
        with httpx.stream(
            "POST",
            f"{env['GATEWAY_BASE_URL']}/chat/completions",
            headers={"Authorization": f"Bearer {env['GATEWAY_API_KEY']}"},
            json=body,
            trust_env=False,
        ) as response:
            assert response.status_code == 200
            call_id = response.headers["X-Skiplec-Call-Id"]
            lines = response.iter_lines()
            assert "partial" in next(lines)
            observer.opened.assert_called_once()
            abort = observer.opened.call_args.args[0]
            if stop == "abort":
                abort.abort()
                assert live_gateway_provider.upstream_closed.wait(2)
                assert all(not line for line in lines)

        assert live_gateway_provider.upstream_closed.wait(2)
        assert finished.wait(5)
        assert abort.aborted
        observer.finished.assert_called_once_with(None, None, None)
        events = [event for event in _wait_for_usage_events(clerk_id) if event.call_id == call_id]
        assert [event.status for event in events] == ["cancelled"]
        assert events[0].output_tokens > 0
    finally:
        agent_server.release_agent(env["GATEWAY_API_KEY"])


def test_agent_abort_stops_an_emitting_upstream_and_records_one_cancellation(
    created_test_user, live_gateway_provider
):
    clerk_id = _clerk_id(created_test_user)
    _set_balance(clerk_id, 100.0)
    live_gateway_provider.RequestHandlerClass = _EmittingUpstreamHandler
    observer = Mock()
    finished = threading.Event()
    observer.finished.side_effect = lambda *args: finished.set()
    env = agent_server.agent_env(clerk_id, attribution=billing.CallAttribution("chat"), observer=observer)
    body = {"model": "gpt-4o-mini", "messages": [{"role": "user", "content": "hi"}], "stream": True}
    try:
        with httpx.stream(
            "POST",
            f"{env['GATEWAY_BASE_URL']}/chat/completions",
            headers={"Authorization": f"Bearer {env['GATEWAY_API_KEY']}"},
            json=body,
            trust_env=False,
        ) as response:
            assert response.status_code == 200
            call_id = response.headers["X-Skiplec-Call-Id"]
            lines = response.iter_lines()
            assert "partial" in next(lines)
            observer.opened.assert_called_once()
            abort = observer.opened.call_args.args[0]
            abort.abort()
            assert live_gateway_provider.upstream_closed.wait(2)
            assert all(not line for line in lines)

        assert finished.wait(5)
        assert abort.aborted
        observer.finished.assert_called_once_with(None, None, None)
        events = [event for event in _wait_for_usage_events(clerk_id) if event.call_id == call_id]
        assert len(events) == 1
        assert (events[0].status, events[0].purpose) == ("cancelled", "chat")
        assert events[0].output_tokens > 0
    finally:
        agent_server.release_agent(env["GATEWAY_API_KEY"])
