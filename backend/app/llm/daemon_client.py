"""HTTP client for the host Skiplec daemon (``agent-connector/``).

The daemon speaks protocol version 2 over HTTP on the host loopback or Docker
bridge gateway. Every request carries the local credential file (never logged
or returned) and a ``Host`` header from the daemon's allowlist. Protocol errors,
missing credentials, an unreachable daemon, 429 rate limits, timeouts and
cancellation are all surfaced as :class:`AgentProviderError` with a readable
message so a call fails explicitly.
"""

from __future__ import annotations

import json
import os
import socket
import threading
import uuid
from collections.abc import Generator
from typing import Any

import httpx

from app.gateway.errors import AgentProviderError
from app.shared.logger import get_logger

logger = get_logger(__name__)

PROTOCOL_VERSION = 2
DEFAULT_DAEMON_URL = "http://host.docker.internal:17890"
DEFAULT_CREDENTIAL_FILE = "/run/skiplec-daemon/daemon-credential"
DEFAULT_RUN_TIMEOUT_SEC = 600.0
CLIENT_IDENTITY = {"name": "skiplec-backend", "title": "Skiplec Backend", "version": "0.1.0"}
START_COMMAND = "npm run -s skiplec -- daemon start"
TIMEOUT_NEXT_STEP = "Retry the request or raise SKIPLEC_DAEMON_RUN_TIMEOUT_SEC."


def daemon_url() -> str:
    return (os.environ.get("SKIPLEC_DAEMON_URL") or DEFAULT_DAEMON_URL).rstrip("/")


def credential_file() -> str:
    return os.environ.get("SKIPLEC_DAEMON_CREDENTIAL_FILE") or DEFAULT_CREDENTIAL_FILE


def run_timeout_sec() -> float:
    raw = (os.environ.get("SKIPLEC_DAEMON_RUN_TIMEOUT_SEC") or "").strip()
    if not raw:
        return DEFAULT_RUN_TIMEOUT_SEC
    try:
        value = float(raw)
    except ValueError:
        return DEFAULT_RUN_TIMEOUT_SEC
    return value if value > 0 else DEFAULT_RUN_TIMEOUT_SEC


def read_credential(path: str | None = None) -> str | None:
    """Read the daemon credential file; missing or empty returns ``None`` without logging the value."""
    target = path or credential_file()
    try:
        with open(target, encoding="utf-8") as handle:
            value = handle.read().strip()
    except OSError:
        return None
    return value or None


class DaemonClient:
    """Minimal protocol-version-2 client for the host daemon."""

    def __init__(
        self,
        *,
        base_url: str | None = None,
        credential_path: str | None = None,
        transport: httpx.BaseTransport | None = None,
        timeout: float | None = None,
    ) -> None:
        self.base_url = (base_url or daemon_url()).rstrip("/")
        self.credential_path = credential_path or credential_file()
        self._default_timeout = timeout or 30.0
        # Reusing an idle socket the daemon just closed would look like a connection lost after delivery.
        self._client = httpx.Client(
            base_url=self.base_url,
            transport=transport,
            timeout=self._default_timeout,
            limits=httpx.Limits(max_keepalive_connections=0),
        )

    def close(self) -> None:
        self._client.close()

    def __enter__(self) -> DaemonClient:
        return self

    def __exit__(self, *_: object) -> None:
        self.close()

    def _headers(self, credential: str | None) -> dict[str, str]:
        headers = {"Content-Type": "application/json", "Accept": "application/json"}
        if credential:
            headers["Authorization"] = f"Bearer {credential}"
        return headers

    def _credential_error(self, credential: str | None) -> AgentProviderError:
        if credential is None:
            return AgentProviderError(
                "unauthorized",
                f"Skiplec daemon is not configured: the credential file is missing or empty at {self.credential_path}. "
                f"Start the daemon on the host with '{START_COMMAND}' so ~/.skiplec/credential is mounted.",
            )
        return AgentProviderError(
            "unauthorized",
            f"Skiplec daemon rejected the credential from {self.credential_path}. "
            f"Restart the daemon on the host with '{START_COMMAND}' to refresh it.",
        )

    @staticmethod
    def _dns_failure(exc: BaseException) -> bool:
        seen: set[int] = set()
        current: BaseException | None = exc
        while current is not None and id(current) not in seen:
            seen.add(id(current))
            if isinstance(current, socket.gaierror):
                return True
            current = current.__cause__ if current.__cause__ is not None else current.__context__
        return False

    def _connection_error(
        self, exc: httpx.HTTPError, provider: str | None, run_id: str | None = None
    ) -> AgentProviderError:
        # The catalog request concerns the daemon itself, so it names no Provider.
        # ConnectTimeout means the connection was never established, so the request never arrived.
        if isinstance(exc, httpx.TimeoutException) and not isinstance(exc, httpx.ConnectTimeout):
            subject = f"Agent Provider '{provider}' timed out" if provider else "Timed out"
            error = AgentProviderError(
                "timeout",
                f"{subject} waiting for the Skiplec daemon at {self.base_url}. {TIMEOUT_NEXT_STEP}",
                provider=provider,
            )
            error.run_id = run_id
            return error
        if self._dns_failure(exc):
            subject = f"Agent Provider '{provider}' is unavailable: the" if provider else "The"
            host = httpx.URL(self.base_url).host
            return AgentProviderError(
                "provider_unavailable",
                f"{subject} Skiplec container cannot resolve {host}. "
                "Set SKIPLEC_HOST_GATEWAY in deploy/.env to the host address and run the start command again.",
                provider=provider,
                retryable=True,
            )
        detail = f"{exc.__class__.__name__}: {exc}"
        if isinstance(exc, (httpx.RemoteProtocolError, httpx.ReadError)):
            subject = f"Agent Provider '{provider}'" if provider else "Skiplec"
            error = AgentProviderError(
                "provider_unavailable",
                f"{subject} lost its connection to the Skiplec daemon mid-run ({detail}). "
                f"The daemon may have stopped; retry the request once it is running at {self.base_url}.",
                provider=provider,
                retryable=True,
            )
            # The Provider may already have spent quota, so the call is recorded as sent.
            error.reached_upstream = True
            error.run_id = run_id
            return error
        subject = f"Agent Provider '{provider}' is unavailable: the" if provider else "The"
        return AgentProviderError(
            "provider_unavailable",
            f"{subject} Skiplec daemon is not running at {self.base_url} ({detail}). "
            f"Start it on the host with '{START_COMMAND}'.",
            provider=provider,
            retryable=True,
        )

    def _error_from_payload(
        self,
        error: object,
        *,
        http_status: int | None,
        provider: str | None,
        credential: str | None,
        fallback_text: str = "",
    ) -> AgentProviderError:
        details = error.get("details") if isinstance(error, dict) else None
        code = str(error.get("code")) if isinstance(error, dict) and error.get("code") else "daemon_error"
        raw_message = error.get("message") if isinstance(error, dict) else None
        message = str(raw_message) if raw_message else fallback_text[:300]
        retryable = bool(error.get("retryable")) if isinstance(error, dict) else False
        if code == "unauthorized" or http_status == 401:
            err = self._credential_error(credential)
            err.http_status = http_status
            return err
        if code == "protocol_version_mismatch" or (http_status == 400 and "protocol_version" in message):
            return AgentProviderError(
                code,
                f"Skiplec daemon protocol version mismatch: backend speaks protocol {PROTOCOL_VERSION}, "
                f"daemon reported {details or message}. Update and restart the daemon and backend together.",
                provider=provider,
                http_status=http_status,
            )
        if code == "forbidden_host":
            return AgentProviderError(
                code,
                f"Skiplec daemon rejected the Host header for {self.base_url}. "
                "Use 127.0.0.1, localhost or host.docker.internal in SKIPLEC_DAEMON_URL.",
                provider=provider,
                http_status=http_status,
            )
        if code == "concurrency_limit":
            return AgentProviderError(
                code,
                f"Skiplec daemon is at its concurrency limit; retry the task later ({message}).",
                provider=provider,
                http_status=http_status,
                retryable=True,
            )
        if code == "rate_limited":
            return AgentProviderError(
                code,
                f"Skiplec daemon rate limited this request: {message}",
                provider=provider,
                http_status=http_status,
                retryable=retryable,
            )
        if code == "provider_rate_limited":
            return AgentProviderError(
                code,
                f"Agent Provider '{provider or 'external'}' is rate limited (HTTP 429): {message}",
                provider=provider,
                http_status=http_status,
                retryable=retryable,
            )
        if code == "provider_quota_exhausted":
            return AgentProviderError(
                code,
                f"Agent Provider '{provider or 'external'}' exhausted its quota: {message}",
                provider=provider,
                http_status=http_status,
                retryable=False,
            )
        if code == "provider_permission_denied":
            return AgentProviderError(
                code,
                f"Agent Provider '{provider or 'external'}' had actions denied: {message}",
                provider=provider,
                http_status=http_status,
            )
        if code == "capability_unsupported":
            return AgentProviderError(
                code,
                f"Agent Provider '{provider or 'external'}' does not support this request: {message}",
                provider=provider,
                http_status=http_status,
            )
        if code == "provider_auth_error":
            return AgentProviderError(
                code,
                f"Agent Provider '{provider or 'external'}' rejected its local login: {message}",
                provider=provider,
                http_status=http_status,
            )
        if code == "session_not_found":
            return AgentProviderError(
                code,
                f"Agent Provider '{provider or 'external'}' session was not found: {message}",
                provider=provider,
                http_status=http_status,
            )
        if code == "cancelled":
            return AgentProviderError(
                code,
                f"Agent Provider '{provider or 'external'}' run was cancelled: {message}",
                provider=provider,
                http_status=http_status,
            )
        if code == "timeout":
            return AgentProviderError(
                code,
                f"Agent Provider '{provider or 'external'}' timed out: {message}. {TIMEOUT_NEXT_STEP}",
                provider=provider,
                http_status=http_status,
            )
        if code == "provider_unavailable":
            return AgentProviderError(
                code,
                f"Agent Provider '{provider or 'external'}' is unavailable: {message}",
                provider=provider,
                http_status=http_status,
                retryable=retryable,
            )
        if code in {"provider_error", "invalid_request", "payload_too_large"}:
            return AgentProviderError(
                code,
                f"Agent Provider '{provider or 'external'}' task failed: {message}",
                provider=provider,
                http_status=http_status,
                retryable=retryable,
            )
        return AgentProviderError(
            code,
            f"Skiplec daemon error ({code}): {message}",
            provider=provider,
            http_status=http_status,
            retryable=retryable,
        )

    def _error_from_response(
        self,
        response: httpx.Response,
        *,
        provider: str | None,
        credential: str | None,
    ) -> AgentProviderError:
        try:
            payload = response.json()
        except ValueError:
            payload = {}
        error = payload.get("error") if isinstance(payload, dict) else None
        return self._error_from_payload(
            error,
            http_status=response.status_code,
            provider=provider,
            credential=credential,
            fallback_text=response.text,
        )

    def _request(
        self,
        method: str,
        path: str,
        *,
        json_body: dict[str, Any] | None = None,
        provider: str | None = None,
        timeout: float | None = None,
        run_id: str | None = None,
    ) -> dict[str, Any]:
        credential = read_credential(self.credential_path)
        logger.info(
            "daemon request",
            extra={"method": method, "path": path, "credential_present": credential is not None},
        )
        try:
            response = self._client.request(
                method,
                path,
                json=json_body,
                headers=self._headers(credential),
                timeout=timeout or self._default_timeout,
            )
        except httpx.HTTPError as exc:
            raise self._connection_error(exc, provider, run_id) from exc
        if not response.is_success:
            raise self._error_from_response(response, provider=provider, credential=credential)
        try:
            payload = response.json()
        except ValueError as exc:
            raise AgentProviderError(
                "internal",
                f"Skiplec daemon returned a non-JSON response for {method} {path}.",
                provider=provider,
                http_status=response.status_code,
            ) from exc
        if not isinstance(payload, dict):
            raise AgentProviderError(
                "internal",
                f"Skiplec daemon returned an unexpected response shape for {method} {path}.",
                provider=provider,
                http_status=response.status_code,
            )
        return payload

    def handshake(self, *, provider: str | None = None, timeout: float = 5.0) -> dict[str, Any]:
        payload = self._request(
            "POST",
            "/v1/handshake",
            json_body={"protocol_version": PROTOCOL_VERSION, "client": CLIENT_IDENTITY},
            provider=provider,
            timeout=timeout,
        )
        version = payload.get("protocol_version")
        if version != PROTOCOL_VERSION:
            raise AgentProviderError(
                "protocol_version_mismatch",
                f"Skiplec daemon protocol version mismatch: backend speaks protocol {PROTOCOL_VERSION}, "
                f"daemon reported {version}. Update and restart the daemon and backend together.",
                provider=provider,
            )
        return payload

    def provider_catalog(self) -> list[dict]:
        payload = self.handshake(timeout=2.0)
        catalog = payload.get("provider_catalog")
        if catalog is None:
            raise AgentProviderError(
                "provider_catalog_missing",
                "Skiplec daemon did not report its provider catalog; the daemon is older than this backend. "
                "Update the daemon on the host and restart it.",
            )
        return catalog

    def _run_body(
        self,
        *,
        run_id: str,
        provider: str,
        model: str,
        prompt: str,
        system_prompt: str | None,
        output_schema: dict[str, Any] | None,
        effort: str | None,
        max_turns: int | None,
        images: list[dict[str, Any]] | None,
        timeout: float,
        stream: bool,
        mode: str | None = None,
        tools: list[dict[str, Any]] | None = None,
        session: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        body: dict[str, Any] = {
            "protocol_version": PROTOCOL_VERSION,
            "run_id": run_id,
            "provider": provider,
            "model": model,
            "prompt": prompt,
            "client": CLIENT_IDENTITY,
            "timeout_sec": timeout,
        }
        if system_prompt:
            body["system_prompt"] = system_prompt
        if output_schema is not None:
            body["output_schema"] = output_schema
        if effort:
            body["effort"] = effort
        if max_turns is not None:
            body["max_turns"] = max_turns
        if images:
            body["images"] = images
        if mode:
            body["mode"] = mode
        if tools:
            body["tools"] = tools
        if session:
            body["session"] = session
        if stream:
            body["stream"] = True
        return body

    def _start_cancel_watch(
        self,
        run_id: str,
        provider: str,
        cancel_event: threading.Event | None,
    ) -> tuple[threading.Event, threading.Thread | None]:
        stop_watch = threading.Event()
        if cancel_event is None:
            return stop_watch, None

        def watch_cancel() -> None:
            while not stop_watch.is_set():
                if cancel_event.wait(0.05):
                    while not stop_watch.is_set():
                        try:
                            self._request("DELETE", f"/v1/runs/{run_id}", provider=provider, timeout=10.0)
                            return
                        except AgentProviderError as exc:
                            if exc.code in {"run_not_found", "not_found"}:
                                # The POST may still be in flight before the daemon registers the run.
                                stop_watch.wait(0.05)
                                continue
                            logger.warning(f"Failed to cancel daemon run {run_id}: {exc}")
                            return
                        except Exception as exc:  # pragma: no cover - best-effort cancellation
                            logger.warning(f"Failed to cancel daemon run {run_id}: {exc}")
                            return

        watcher = threading.Thread(target=watch_cancel, name="daemon-cancel-watch", daemon=True)
        watcher.start()
        return stop_watch, watcher

    @staticmethod
    def _stop_cancel_watch(stop_watch: threading.Event, watcher: threading.Thread | None) -> None:
        stop_watch.set()
        if watcher is not None:
            watcher.join(timeout=1.0)

    def run(
        self,
        *,
        provider: str,
        model: str,
        prompt: str,
        system_prompt: str | None = None,
        output_schema: dict[str, Any] | None = None,
        effort: str | None = None,
        timeout_sec: float | None = None,
        max_turns: int | None = None,
        images: list[dict[str, Any]] | None = None,
        cancel_event: threading.Event | None = None,
    ) -> dict[str, Any]:
        if cancel_event is not None and cancel_event.is_set():
            raise AgentProviderError(
                "cancelled", f"Agent Provider '{provider}' run was cancelled before it started.", provider=provider
            )
        run_id = f"backend-{uuid.uuid4().hex[:16]}"
        timeout = float(timeout_sec or run_timeout_sec())
        body = self._run_body(
            run_id=run_id,
            provider=provider,
            model=model,
            prompt=prompt,
            system_prompt=system_prompt,
            output_schema=output_schema,
            effort=effort,
            max_turns=max_turns,
            images=images,
            timeout=timeout,
            stream=False,
        )
        stop_watch, watcher = self._start_cancel_watch(run_id, provider, cancel_event)
        try:
            return self._request(
                "POST",
                "/v1/runs",
                json_body=body,
                provider=provider,
                timeout=timeout + 30.0,
                run_id=run_id,
            )
        finally:
            self._stop_cancel_watch(stop_watch, watcher)

    def stream(
        self,
        *,
        provider: str,
        model: str,
        prompt: str,
        system_prompt: str | None = None,
        output_schema: dict[str, Any] | None = None,
        effort: str | None = None,
        timeout_sec: float | None = None,
        max_turns: int | None = None,
        images: list[dict[str, Any]] | None = None,
        mode: str | None = None,
        tools: list[dict[str, Any]] | None = None,
        session: dict[str, Any] | None = None,
        cancel_event: threading.Event | None = None,
    ) -> Generator[dict[str, Any], None, None]:
        """Yield ``text`` deltas, ``tool_call`` requests and the final ``result`` from the daemon's NDJSON stream.

        Closing the generator closes the response, which tells the daemon to cancel the run.
        """
        if cancel_event is not None and cancel_event.is_set():
            raise AgentProviderError(
                "cancelled", f"Agent Provider '{provider}' run was cancelled before it started.", provider=provider
            )
        run_id = f"backend-{uuid.uuid4().hex[:16]}"
        timeout = float(timeout_sec or run_timeout_sec())
        body = self._run_body(
            run_id=run_id,
            provider=provider,
            model=model,
            prompt=prompt,
            system_prompt=system_prompt,
            output_schema=output_schema,
            effort=effort,
            max_turns=max_turns,
            images=images,
            timeout=timeout,
            stream=True,
            mode=mode,
            tools=tools,
            session=session,
        )
        credential = read_credential(self.credential_path)
        logger.info(
            "daemon request",
            extra={"method": "POST", "path": "/v1/runs", "credential_present": credential is not None},
        )
        stop_watch, watcher = self._start_cancel_watch(run_id, provider, cancel_event)
        saw_result = False
        try:
            with self._client.stream(
                "POST",
                "/v1/runs",
                json=body,
                headers=self._headers(credential),
                timeout=timeout + 30.0,
            ) as response:
                if not response.is_success:
                    response.read()
                    raise self._error_from_response(response, provider=provider, credential=credential)
                for line in response.iter_lines():
                    if not line.strip():
                        continue
                    try:
                        event = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    if not isinstance(event, dict):
                        continue
                    event_type = event.get("type")
                    if event_type == "ping":
                        continue
                    if event_type == "text":
                        text = event.get("text")
                        if isinstance(text, str) and text:
                            yield {"type": "text", "text": text}
                        continue
                    if event_type == "tool_call":
                        arguments = event.get("arguments")
                        yield {
                            "type": "tool_call",
                            "run_id": run_id,
                            "call_id": event.get("call_id"),
                            "name": event.get("name"),
                            "arguments": arguments if isinstance(arguments, dict) else {},
                        }
                        continue
                    if event_type == "error":
                        raise self._error_from_payload(
                            event.get("error"),
                            http_status=response.status_code,
                            provider=provider,
                            credential=credential,
                        )
                    if event_type == "result":
                        saw_result = True
                        yield {**event, "type": "result"}
                        break
            if not saw_result:
                lost = AgentProviderError(
                    "provider_unavailable",
                    f"Agent Provider '{provider}' lost its connection to the Skiplec daemon before the run finished. "
                    f"The daemon may have stopped; retry the request once it is running at {self.base_url}.",
                    provider=provider,
                    retryable=True,
                )
                lost.reached_upstream = True
                lost.run_id = run_id
                raise lost
        except httpx.HTTPError as exc:
            raise self._connection_error(exc, provider, run_id) from exc
        finally:
            self._stop_cancel_watch(stop_watch, watcher)

    def tool_result(
        self,
        run_id: str,
        call_id: str,
        content: Any,
        *,
        is_error: bool,
        provider: str | None = None,
    ) -> bool:
        """Deliver one tool result to a running run; ``False`` means the run already ended."""
        try:
            self._request(
                "POST",
                f"/v1/runs/{run_id}/tool-results",
                json_body={"call_id": call_id, "content": content, "is_error": is_error},
                provider=provider,
                timeout=10.0,
            )
        except AgentProviderError as exc:
            if exc.code in {"run_not_found", "not_found"}:
                return False
            raise
        return True

    def cancel(self, run_id: str, *, provider: str | None = None) -> dict[str, Any]:
        try:
            return self._request("DELETE", f"/v1/runs/{run_id}", provider=provider, timeout=10.0)
        except AgentProviderError as exc:
            if exc.code in {"run_not_found", "not_found"}:
                return {"run_id": run_id, "cancelled": False, "status": "finished"}
            raise

    def status(self, run_id: str, *, provider: str | None = None) -> dict[str, Any]:
        return self._request("GET", f"/v1/runs/{run_id}", provider=provider, timeout=10.0)


__all__ = [
    "AgentProviderError",
    "CLIENT_IDENTITY",
    "DEFAULT_CREDENTIAL_FILE",
    "DEFAULT_DAEMON_URL",
    "DEFAULT_RUN_TIMEOUT_SEC",
    "PROTOCOL_VERSION",
    "START_COMMAND",
    "DaemonClient",
    "credential_file",
    "daemon_url",
    "read_credential",
    "run_timeout_sec",
]
