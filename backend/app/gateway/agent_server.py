"""Loopback HTTP endpoint for Node agents bound to a gateway account and Endpoint."""

from __future__ import annotations

import json
import socket
import threading
import time
from collections.abc import Iterator
from contextlib import closing, contextmanager, suppress
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Protocol
from uuid import uuid4

from app.shared.logger import get_logger

from .billing import CallAttribution
from .capabilities import messages_capability
from .core import PreparedChat, new_call_id, prepare_chat
from .errors import GatewayAuthError, GatewayError
from .protocols import StreamAbort
from .requests import MAX_AGENT_REQUEST_BYTES, ParsedChatRequest, parse_chat_request, parse_json_object

logger = get_logger(__name__)


BINDING_TTL_SECONDS = 3600.0


class AgentCallObserver(Protocol):
    def authorize(self) -> None: ...
    def opened(self, abort: StreamAbort) -> None: ...
    def finished(
        self, usage: dict[str, Any] | None, amount: float | None, error: GatewayError | None
    ) -> None: ...


@contextmanager
def _observer_callback(phase: str, call_id: str) -> Iterator[None]:
    try:
        yield
    except Exception:
        logger.warning(
            "Agent gateway observer callback failed",
            exc_info=True,
            extra={
                "event_domain": "llm",
                "event_action": "gateway_agent_observer",
                "event_outcome": "failure",
                "fields": {"call_id": call_id, "phase": phase},
            },
        )


@dataclass(frozen=True)
class AgentBinding:
    clerk_user_id: str
    provider_id: str | None
    attribution: CallAttribution
    created_at: float
    observer: AgentCallObserver | None


class _GatewayHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, server_address: tuple[str, int]) -> None:
        super().__init__(server_address, _GatewayRequestHandler)
        self.bindings: dict[str, AgentBinding] = {}
        self.bindings_lock = threading.Lock()


_server: _GatewayHTTPServer | None = None
_server_lock = threading.Lock()


def _get_server() -> _GatewayHTTPServer:
    global _server
    if _server is not None:
        return _server
    with _server_lock:
        if _server is None:
            _server = _GatewayHTTPServer(("127.0.0.1", 0))
            thread = threading.Thread(target=_server.serve_forever, name="gateway-agent-http", daemon=True)
            thread.start()
    return _server


def agent_env(
    clerk_user_id: str,
    provider_id: str | None = None,
    *,
    attribution: CallAttribution,
    observer: AgentCallObserver | None = None,
) -> dict[str, str]:
    """Return Node agent environment variables that route provider calls through the gateway."""
    if not isinstance(clerk_user_id, str) or not clerk_user_id.strip():
        raise GatewayAuthError("Authentication is required for agent gateway access")
    server = _get_server()
    token = f"gw_{uuid4().hex}{uuid4().hex}"
    now = time.monotonic()
    with server.bindings_lock:
        expired = [key for key, item in server.bindings.items() if now - item.created_at > BINDING_TTL_SECONDS]
        for key in expired:
            del server.bindings[key]
        server.bindings[token] = AgentBinding(
            clerk_user_id=clerk_user_id.strip(),
            provider_id=provider_id,
            attribution=attribution,
            created_at=now,
            observer=observer,
        )
    base_url = f"http://127.0.0.1:{server.server_address[1]}/v1"
    return {"GATEWAY_API_KEY": token, "GATEWAY_BASE_URL": base_url}


def release_agent(token: str) -> None:
    """Revoke the binding for future requests."""
    server = _server
    if server is not None:
        with server.bindings_lock:
            server.bindings.pop(token, None)


@contextmanager
def _watch_disconnect(connection: socket.socket, abort: StreamAbort | None) -> Iterator[None]:
    """Watch for client EOF while the request thread blocks on a silent upstream."""
    if abort is None:
        yield
        return
    finished = threading.Event()

    def watch() -> None:
        with suppress(OSError):
            if connection.recv(1, socket.MSG_PEEK):
                return
        if not finished.is_set():
            abort.abort()

    watcher = threading.Thread(target=watch, name="gateway-agent-disconnect")
    watcher.start()
    try:
        yield
    finally:
        finished.set()
        # SSE owns the connection through close, so its read side can wake the watcher.
        with suppress(OSError):
            connection.shutdown(socket.SHUT_RD)
        watcher.join()


class _GatewayRequestHandler(BaseHTTPRequestHandler):
    server: _GatewayHTTPServer
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002 - stdlib signature
        return

    def _json(self, status: int, payload: dict[str, Any], *, call_id: str | None = None) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        if self.close_connection:
            self.send_header("Connection", "close")
        if call_id:
            self.send_header("X-Skiplec-Call-Id", call_id)
        self.end_headers()
        self.wfile.write(body)

    def _sse(self, payload: dict[str, Any] | str) -> None:
        data = payload if isinstance(payload, str) else json.dumps(payload, ensure_ascii=False)
        self.wfile.write(f"data: {data}\n\n".encode())
        self.wfile.flush()

    def _binding(self) -> AgentBinding | None:
        authorization = self.headers.get("Authorization", "")
        token = authorization.removeprefix("Bearer ").strip() if authorization.startswith("Bearer ") else ""
        if not token:
            return None
        now = time.monotonic()
        with self.server.bindings_lock:
            binding = self.server.bindings.get(token)
            if binding is not None and now - binding.created_at > BINDING_TTL_SECONDS:
                del self.server.bindings[token]
                return None
            return binding

    def _error(self, status: int, code: str, message: str, call_id: str) -> None:
        self._json(status, {"error": {"code": code, "message": message, "call_id": call_id}}, call_id=call_id)

    def _gateway_error(self, exc: GatewayError, call_id: str) -> None:
        if not exc.call_id:
            exc.call_id = call_id
        self._json(exc.status_code, exc.to_payload(), call_id=exc.call_id)

    def do_POST(self) -> None:  # noqa: N802 - stdlib method name
        call_id = new_call_id()
        if self.path.rstrip("/") not in {"/v1/chat/completions", "/chat/completions"}:
            self._error(404, "not_found", "Gateway endpoint not found", call_id)
            return
        binding = self._binding()
        if binding is None:
            # The unread POST body belongs to this rejected request.
            self.close_connection = True
            self._error(401, "unauthorized", "Invalid gateway agent credential", call_id)
            return
        raw_length = self.headers.get("Content-Length")
        if raw_length is None:
            self._error(400, "invalid_request", "Content-Length header is required", call_id)
            return
        try:
            length = int(raw_length)
        except (TypeError, ValueError):
            self._error(400, "invalid_request", "Invalid Content-Length header", call_id)
            return
        if length <= 0 or length > MAX_AGENT_REQUEST_BYTES:
            self._error(400, "invalid_request", "Invalid Content-Length header", call_id)
            return
        raw = self.rfile.read(length)
        if len(raw) != length:
            self._error(400, "invalid_request", "Request body length does not match Content-Length", call_id)
            return
        try:
            parsed = parse_chat_request(parse_json_object(raw))
            if binding.observer is not None:
                binding.observer.authorize()
        except GatewayError as exc:
            self._gateway_error(exc, call_id)
            return
        except Exception:
            # A call is billed, so it needs an explicit approval.
            logger.exception("Agent gateway authorization failed", extra={"fields": {"call_id": call_id}})
            self._error(500, "internal_error", "Model call could not be authorized", call_id)
            return
        try:
            self._call(binding, parsed, call_id)
        except ConnectionError:
            self.close_connection = True

    def _call(self, binding: AgentBinding, parsed: ParsedChatRequest, call_id: str) -> None:
        observer = binding.observer
        usage = amount = error = None
        streaming = False
        try:
            prepared = prepare_chat(
                binding.clerk_user_id,
                binding.provider_id,
                parsed.model,
                messages_capability(parsed.messages),
                attribution=binding.attribution,
                call_id=call_id,
            )
            if parsed.stream:
                streaming = True
                result = self._stream(prepared, parsed, call_id, observer)
                if result is None:
                    return
                usage, amount = result
            else:
                # complete() exposes the settled charge through its meter.
                meter = None
                if observer is not None:
                    meter = prepared._meter(
                        prepared.endpoint,
                        call_id,
                        parsed.messages,
                        parsed.tools,
                        prepared._capped_max_tokens(prepared.endpoint, parsed.max_tokens),
                    )
                payload = prepared.complete(
                    parsed.messages,
                    max_tokens=parsed.max_tokens,
                    temperature=parsed.temperature,
                    tools=parsed.tools,
                    extra=parsed.extra or None,
                    call_id=call_id,
                    meter=meter,
                )
                usage = payload.get("usage")
                amount = float(meter.amount) if meter is not None else None
        except GatewayError as exc:
            exc.call_id = exc.call_id or call_id
            error = exc
        finally:
            if observer is not None:
                with _observer_callback("finished", call_id):
                    observer.finished(usage, amount, error)

        if streaming:
            if error is not None:
                self._sse(error.to_payload())
            if error is None or observer is None:
                self._sse("[DONE]")
        elif error is not None:
            self._gateway_error(error, call_id)
        else:
            self._json(200, payload, call_id=payload.get("call_id"))

    def _stream(
        self,
        prepared: PreparedChat,
        parsed: ParsedChatRequest,
        call_id: str,
        observer: AgentCallObserver | None,
    ) -> tuple[dict[str, Any] | None, float | None] | None:
        self.close_connection = True
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "close")
        self.send_header("X-Skiplec-Call-Id", call_id)
        self.end_headers()
        created = int(time.time())

        def chunk(delta: dict[str, Any], finish_reason: str | None = None) -> dict[str, Any]:
            return {
                "id": call_id,
                "object": "chat.completion.chunk",
                "created": created,
                "model": prepared.model,
                "choices": [{"index": 0, "delta": delta, "finish_reason": finish_reason}],
                "call_id": call_id,
            }

        abort = None
        if observer is not None:
            abort = StreamAbort(call_id)
            with _observer_callback("opened", call_id):
                observer.opened(abort)
            # The protocols bind the upstream socket only after response headers arrive.
            if abort.aborted:
                return None
        events = prepared.stream(
            parsed.messages,
            max_tokens=parsed.max_tokens,
            temperature=parsed.temperature,
            tools=parsed.tools,
            extra=parsed.extra or None,
            call_id=call_id,
            abort=abort,
        )
        result = usage = None
        with _watch_disconnect(self.connection, abort), closing(events):
            for event in events:
                if abort is not None and abort.aborted:
                    return None
                event_type = event.get("type")
                if event_type == "text":
                    self._sse(chunk({"content": event["text"]}))
                elif event_type == "tool_start":
                    self._sse(
                        chunk(
                            {
                                "tool_calls": [
                                    {
                                        "index": event.get("index", 0),
                                        "id": event.get("id", ""),
                                        "type": "function",
                                        "function": {"name": event.get("name", ""), "arguments": ""},
                                    }
                                ]
                            }
                        )
                    )
                elif event_type == "tool_args":
                    self._sse(
                        chunk(
                            {
                                "tool_calls": [
                                    {
                                        "index": event.get("index", 0),
                                        "function": {"arguments": event.get("delta", "")},
                                    }
                                ]
                            }
                        )
                    )
                elif event_type == "finish":
                    self._sse(chunk({}, event.get("finish_reason", "stop")))
                elif event_type == "usage":
                    usage = event.get("usage")
                    self._sse(
                        {
                            "id": call_id,
                            "object": "chat.completion.chunk",
                            "created": created,
                            "model": prepared.model,
                            "choices": [],
                            "usage": usage or {},
                            "call_id": call_id,
                        }
                    )
                elif event_type == "done":
                    result = usage, event.get("amount")
        return result
