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
