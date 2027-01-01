"""Real-socket deadline regression tests for gateway streaming reads."""

from __future__ import annotations

import json
import socketserver
import threading

import pytest

from app.gateway import protocols
from app.gateway.errors import UpstreamTimeoutError
from tests.gateway.conftest import make_endpoint


class _SilentStreamServer(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True
    block_on_close = False


class _DripHandler(socketserver.BaseRequestHandler):
    """Send headers, then a whitespace chunk every 0.05s, then an optional tail."""

    def handle(self):
        request = b""
        try:
            while b"\r\n\r\n" not in request:
                chunk = self.request.recv(65536)
                if not chunk:
                    return
                request += chunk
            self.request.sendall(
                b"HTTP/1.1 200 OK\r\n"
                b"Content-Type: application/json\r\n"
                b"Transfer-Encoding: chunked\r\n"
                b"Connection: close\r\n\r\n"
            )
            rounds = 0
            while self.server.rounds is None or rounds < self.server.rounds:
                self._chunk(b" \n")
                rounds += 1
                if self.server.stop.wait(0.05):
                    return
            if self.server.tail:
                self._chunk(self.server.tail)
            self.request.sendall(b"0\r\n\r\n")
        except OSError:
            return

    def _chunk(self, data: bytes) -> None:
        self.request.sendall(f"{len(data):x}\r\n".encode("ascii") + data + b"\r\n")


def _drip_server(rounds: int | None, tail: bytes = b"") -> tuple[_SilentStreamServer, threading.Thread]:
    server = _SilentStreamServer(("127.0.0.1", 0), _DripHandler)
    server.rounds = rounds
    server.tail = tail
    server.stop = threading.Event()
    thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
    thread.start()
    return server, thread


def _stop_server(server: _SilentStreamServer, thread: threading.Thread) -> None:
    server.stop.set()
    server.shutdown()
    server.server_close()
    thread.join(timeout=2)


def _complete(endpoint, *, call_id: str, timeout: float | None, deadline: float | None) -> dict:
    messages = [{"role": "user", "content": "hi"}]
    if endpoint.protocol == "openai_chat":
        return protocols.openai_chat_complete(
            endpoint, messages, call_id=call_id, timeout=timeout, deadline=deadline
        )
    return protocols.openai_responses_complete(
        endpoint, messages, call_id=call_id, timeout=timeout, deadline=deadline
    )


def test_real_socket_stream_times_out_at_deadline():
    line = f"data: {json.dumps({'choices': [{'delta': {'content': 'partial'}}]})}\n\n".encode()
    stop = threading.Event()

    class Handler(socketserver.BaseRequestHandler):
        def handle(self):
            request = b""
            try:
                while b"\r\n\r\n" not in request:
                    chunk = self.request.recv(65536)
                    if not chunk:
                        return
                    request += chunk
                self.request.sendall(
                    b"HTTP/1.1 200 OK\r\n"
                    b"Content-Type: text/event-stream\r\n"
                    b"Transfer-Encoding: chunked\r\n"
                    b"Connection: close\r\n\r\n"
                )
                self.request.sendall(f"{len(line):x}\r\n".encode("ascii") + line + b"\r\n")
                stop.wait(5)
            except OSError:
                return

    server = _SilentStreamServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
    thread.start()
    try:
        host, port = server.server_address
        endpoint = make_endpoint(
            protocol="openai_chat",
            driver="openai_chat",
            base_url=f"http://{host}:{port}/v1",
        )
        deadline = protocols._monotonic() + 0.3
        started = protocols._monotonic()
        events = protocols.stream_openai_chat(
            endpoint,
            [{"role": "user", "content": "hi"}],
            call_id="call_real_socket_deadline",
            deadline=deadline,
        )

        received: list[dict] = []
        with pytest.raises(UpstreamTimeoutError):
            for event in events:
                received.append(event)
        elapsed = protocols._monotonic() - started

        assert received == [{"type": "text", "text": "partial"}]
        assert 0.2 <= elapsed < 1.3
    finally:
        stop.set()
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)


@pytest.mark.parametrize("protocol", ["openai_chat", "openai_responses"])
def test_real_socket_complete_times_out_at_deadline_while_keep_alive_continues(protocol):
    server, thread = _drip_server(rounds=None)
    try:
        host, port = server.server_address
        endpoint = make_endpoint(
            protocol=protocol,
            driver=protocol,
            base_url=f"http://{host}:{port}/v1",
        )
        deadline = protocols._monotonic() + 0.4
        started = protocols._monotonic()
        with pytest.raises(UpstreamTimeoutError, match="Upstream request timed out"):
            _complete(endpoint, call_id="call_complete_drip_deadline", timeout=5.0, deadline=deadline)
        elapsed = protocols._monotonic() - started

        assert 0.3 <= elapsed < 1.5
    finally:
        _stop_server(server, thread)


@pytest.mark.parametrize("protocol", ["openai_chat", "openai_responses"])
def test_real_socket_complete_returns_json_after_slow_keep_alive(protocol):
    body = (
        {
            "choices": [{"message": {"role": "assistant", "content": "ok"}}],
            "usage": {"prompt_tokens": 1, "completion_tokens": 1},
        }
        if protocol == "openai_chat"
        else {"output_text": "ok", "usage": {"input_tokens": 1, "output_tokens": 1}}
    )
    server, thread = _drip_server(rounds=4, tail=json.dumps(body).encode())
    try:
        host, port = server.server_address
        endpoint = make_endpoint(
            protocol=protocol,
            driver=protocol,
            base_url=f"http://{host}:{port}/v1",
        )
        deadline = protocols._monotonic() + 5.0
        payload = _complete(endpoint, call_id="call_complete_slow_json", timeout=5.0, deadline=deadline)

        assert payload["choices"][0]["message"]["content"] == "ok"
    finally:
        _stop_server(server, thread)
