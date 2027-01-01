"""External Agent Provider protocol in the gateway: one-shot runs and tool sessions through the host daemon.

The gateway converts chat messages into the daemon's single prompt, forwards
images, structured-output schemas, thinking effort, modes, tools and saved
sessions, and returns OpenAI-shaped payloads or stream events. A multi-turn
session runs ``stream_turn``: tool calls are executed by the caller and their
results posted back to the daemon. Every failure propagates from the same Agent
Provider, except a missing resumed session, which runs once more with the full
history; no fallback to another model source happens here.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import json
import re
import threading
import time
from collections.abc import Callable, Generator, Iterator
from contextlib import suppress
from dataclasses import dataclass
from typing import Any

from app.gateway.errors import AgentProviderError
from app.llm.daemon_client import DaemonClient, run_timeout_sec
from app.llm.model_source import agent_provider_id
from app.persistence import paid_attempts
from app.persistence.outage import TaskStoreUnavailableError
from app.shared.logger import get_logger

logger = get_logger(__name__)

_DATA_URL_RE = re.compile(r"^data:(image/(?:png|jpeg|webp|gif));base64,(.*)$", re.DOTALL)
_TASK_POLL_INTERVAL_SECONDS = 2.0
_CONCURRENCY_RETRY_INITIAL_SECONDS = 1.0
_CONCURRENCY_RETRY_MAX_SECONDS = 5.0
_RECOVERY_POLL_INTERVAL_SECONDS = 1.0


@dataclass(frozen=True, slots=True)
class AgentTurn:
    """One conversation turn for an external Agent Provider."""

    tools: list[dict[str, Any]]
    call_tool: Callable[[str, str, dict[str, Any]], dict[str, Any]]
    session_id: str | None = None
    resume: str | None = None
    mode: str | None = None
    max_turns: int | None = None


def _agent_provider(endpoint: Any) -> Any:
    agent = endpoint.config.agent if endpoint.config is not None else None
    if agent is None:
        provider_id = agent_provider_id(endpoint.provider_id) or ""
        raise AgentProviderError(
            "provider_unknown",
            f"Agent Provider '{provider_id or endpoint.provider_id}' is not configured for this call. "
            "Choose an Agent Provider model in Settings → Agent Providers.",
            provider=provider_id or None,
        )
    return agent


def _image_url(part: dict[str, Any]) -> str | None:
    image_url = part.get("image_url")
    if isinstance(image_url, dict):
        url = image_url.get("url")
        return url if isinstance(url, str) else None
    return image_url if isinstance(image_url, str) else None


def _decode_image(url: str, provider_id: str) -> dict[str, str]:
    match = _DATA_URL_RE.match(url.strip())
    if match is None:
        raise AgentProviderError(
            "capability_unsupported",
            f"Agent Provider '{provider_id}' accepts images as png, jpeg, webp or gif data URLs only. "
            "Choose another attachment or a Pi model for this step.",
            provider=provider_id or None,
        )
    media_type = match.group(1)
    data = "".join(match.group(2).split())
    try:
        base64.b64decode(data, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise AgentProviderError(
            "capability_unsupported",
            f"Agent Provider '{provider_id}' could not read an image data URL. "
            "Choose another attachment or a Pi model for this step.",
            provider=provider_id or None,
        ) from exc
    return {"media_type": media_type, "data": data}


def _content_text(content: Any, images: list[dict[str, str]], provider_id: str) -> str:
    if content is None:
        return ""
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return str(content)
    parts: list[str] = []
    for part in content:
        if isinstance(part, str):
            if part:
                parts.append(part)
            continue
        if not isinstance(part, dict):
            continue
        part_type = part.get("type")
        if part_type in {"image_url", "input_image"}:
            url = _image_url(part)
            if not url:
                raise AgentProviderError(
                    "capability_unsupported",
                    f"Agent Provider '{provider_id}' received an image without a URL. "
                    "Choose another attachment or a Pi model for this step.",
                    provider=provider_id or None,
                )
            images.append(_decode_image(url, provider_id))
            parts.append(f"[image {len(images)}]")
            continue
        text = part.get("text")
        if isinstance(text, str) and text:
            parts.append(text)
    return "\n".join(parts)


def _convert_messages(
    messages: list[dict[str, Any]], provider_id: str
) -> tuple[str, str, list[dict[str, str]]]:
    images: list[dict[str, str]] = []
    converted: list[dict[str, Any]] = []
    for message in messages:
        role = message.get("role")
        content = _content_text(message.get("content"), images, provider_id)
        converted.append({"role": role, "content": content})
    system_prompt, prompt = _build_agent_prompt(converted)
    return system_prompt, prompt, images


def _build_agent_prompt(messages: list[dict[str, Any]]) -> tuple[str, str]:
    """Split chat messages into the daemon's ``system_prompt`` and single ``prompt`` string."""
    system_parts: list[str] = []
    turns: list[str] = []
    for message in messages:
        role = message.get("role")
        content = str(message.get("content") or "")
        if role == "system":
            if content:
                system_parts.append(content)
        elif role == "assistant":
            turns.append(f"Previous reply:\n{content}")
        elif content:
            turns.append(content)
    return "\n\n".join(system_parts).strip(), "\n\n".join(turns).strip()


def _turn_prompt(
    messages: list[dict[str, Any]], provider_id: str, *, resume: bool
) -> tuple[str, str, list[dict[str, str]]]:
    """Build the system prompt, prompt and images for one Agent session turn."""
    images: list[dict[str, str]] = []
    system_parts: list[str] = []
    for message in messages:
        if message.get("role") != "system":
            continue
        text = _content_text(message.get("content"), images, provider_id)
        if text:
            system_parts.append(text)
    system_prompt = "\n\n".join(system_parts).strip()
    last_user = max(
        (index for index, message in enumerate(messages) if message.get("role") == "user"),
        default=None,
    )
    if resume:
        prompt = (
            _content_text(messages[last_user].get("content"), images, provider_id)
            if last_user is not None
            else ""
        )
        return system_prompt, prompt.strip(), images
    history = [
        message
        for index, message in enumerate(messages)
        if message.get("role") != "system" and index != last_user
    ]
    history_texts: list[str] = []
    for message in history:
        role = str(message.get("role") or "user")
        label = {"user": "User", "assistant": "Assistant"}.get(role, role.capitalize())
        text = _content_text(message.get("content"), images, provider_id)
        history_texts.append(f"{label}:\n{text}")
    current_text = (
        _content_text(messages[last_user].get("content"), images, provider_id)
        if last_user is not None
        else ""
    )
    if history_texts:
        earlier = "\n\n".join(history_texts)
        prompt = f"Earlier conversation, oldest first:\n\n{earlier}\n\nCurrent message:\n{current_text}"
    else:
        prompt = current_text
    return system_prompt, prompt.strip(), images


def _run_options(extra: dict[str, Any] | None) -> tuple[dict[str, Any] | None, str | None]:
    options = extra or {}
    output_schema: dict[str, Any] | None = None
    response_format = options.get("response_format")
    if isinstance(response_format, dict):
        json_schema = response_format.get("json_schema")
        if isinstance(json_schema, dict) and isinstance(json_schema.get("schema"), dict):
            output_schema = json_schema["schema"]
    effort = options.get("reasoning_effort")
    if not isinstance(effort, str) or not effort.strip():
        effort = None
    return output_schema, effort


def _cancelled(provider_id: str) -> AgentProviderError:
    return AgentProviderError(
        "cancelled", f"Agent Provider '{provider_id}' run was cancelled.", provider=provider_id or None
    )


def _effective_deadline(timeout: float | None, deadline: float | None) -> float:
    """The run deadline: the daemon's run timeout floor, capped by a caller deadline.

    A feature's short timeout targets an HTTP model API; a local Agent needs
    seconds just to start, so the daemon's run timeout is the floor.
    """
    limit = time.monotonic() + max(timeout or 0.0, run_timeout_sec())
    return limit if deadline is None else min(limit, deadline)


def _deadline_timeout(provider_id: str) -> AgentProviderError:
    return AgentProviderError(
        "timeout",
        f"Agent Provider '{provider_id}' reached this run's time limit. "
        "Regenerate fewer steps at a time, then retry.",
        provider=provider_id or None,
    )


def _remaining_timeout(provider_id: str, effective_deadline: float) -> float:
    remaining = effective_deadline - time.monotonic()
    if remaining <= 0:
        raise _deadline_timeout(provider_id)
    return remaining


def _combined_cancel_event(
    task_id: str | None,
    cancel_event: threading.Event | None,
) -> tuple[threading.Event, threading.Event, threading.Thread | None]:
    """Merge the caller's cancel event with the task's stop state into one event."""
    stop = threading.Event()
    if not task_id or (cancel_event is not None and cancel_event.is_set()):
        return cancel_event or threading.Event(), stop, None

    from app.document_parsing.task_service import task_manager

    # Attribution can name a document. Only an initially missing row rules out a task watch.
    try:
        if task_manager.get_task(task_id, strict=True) is None:
            return cancel_event or threading.Event(), stop, None
    except TaskStoreUnavailableError:
        logger.warning("Could not identify Agent Provider task %s, keeping stop checks active", task_id, exc_info=True)

    combined = threading.Event()
    if cancel_event is not None and cancel_event.is_set():
        combined.set()

    def monitor() -> None:
        next_check = time.monotonic()
        while not stop.is_set():
            if cancel_event is not None and cancel_event.is_set():
                combined.set()
                return
            now = time.monotonic()
            if now >= next_check:
                next_check = now + _TASK_POLL_INTERVAL_SECONDS
                try:
                    if task_manager.should_stop(task_id):
                        combined.set()
                        return
                except Exception:  # noqa: BLE001 - a failed status read must not stop the run
                    logger.warning("Task stop check failed for Agent Provider call", exc_info=True)
            stop.wait(0.05)

    thread = threading.Thread(target=monitor, name="agent-provider-task-watch", daemon=True)
    thread.start()
    return combined, stop, thread


def _stop_monitor(stop: threading.Event, monitor: threading.Thread | None) -> None:
    stop.set()
    if monitor is not None:
        monitor.join(timeout=1.0)


def _usage_from_daemon(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, dict):
        return {}
    pairs = (
        ("input_tokens", "input_tokens"),
        ("output_tokens", "output_tokens"),
        ("cache_read_tokens", "cache_read_input_tokens"),
        ("cache_write_tokens", "cache_creation_input_tokens"),
        ("total_tokens", "total_tokens"),
    )
    usage: dict[str, Any] = {}
    for source_key, target_key in pairs:
        value = raw.get(source_key)
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            usage[target_key] = value
    return usage


def _completion_payload(payload: dict[str, Any]) -> dict[str, Any]:
    structured = payload.get("structured_output")
    content = (
        json.dumps(structured, ensure_ascii=False)
        if structured is not None
        else str(payload.get("text") or "")
    )
    return {
        "choices": [
            {
                "index": 0,
                "message": {"role": "assistant", "content": content},
                "finish_reason": "stop",
            }
        ],
        "usage": _usage_from_daemon(payload.get("usage")),
    }


def _result_text(result: dict[str, Any]) -> str:
    structured = result.get("structured_output")
    if structured is not None:
        return json.dumps(structured, ensure_ascii=False)
    return str(result.get("text") or "")


def _translate_stream(
    first: dict[str, Any],
    events: Iterator[dict[str, Any]],
    *,
    preview: bool = False,
) -> Generator[dict[str, Any], None, None]:
    result: dict[str, Any] | None = None
    sent: list[str] = []
    try:
        current: dict[str, Any] | None = first
        while current is not None:
            event_type = current.get("type")
            if event_type == "text":
                text = current.get("text")
                if preview and isinstance(text, str) and text:
                    sent.append(text)
                    yield {"type": "text", "text": text}
            elif event_type == "result":
                result = current
                break
            try:
                current = next(events)
            except StopIteration:
                break
    finally:
        close = getattr(events, "close", None)
        if callable(close):
            close()
    if result is not None:
        final_text = _result_text(result)
        if preview:
            if not sent:
                if final_text:
                    yield {"type": "text", "text": final_text}
            elif "".join(sent).strip() != final_text.strip():
                yield {"type": "final", "text": final_text}
        elif final_text:
            yield {"type": "text", "text": final_text}
        usage = _usage_from_daemon(result.get("usage"))
        if usage:
            yield {"type": "usage", "usage": usage}
    yield {"type": "done"}


def _next_stream_start(
    *,
    provider_id: str,
    open_stream: Callable[[float], Generator[dict[str, Any], None, None]],
    combined: threading.Event,
    effective_deadline: float,
    delay: float,
) -> tuple[dict[str, Any] | None, Generator[dict[str, Any], None, None] | None, float]:
    """Start one daemon stream and prefetch its first event, waiting on concurrency limits.

    Returns ``(None, None, delay)`` when the stream ends without yielding.
    """
    while True:
        if combined.is_set():
            raise _cancelled(provider_id)
        remaining_timeout = _remaining_timeout(provider_id, effective_deadline)
        events = open_stream(remaining_timeout)
        try:
            first = next(events)
        except StopIteration:
            events.close()
            return None, None, delay
        except AgentProviderError as exc:
            events.close()
            if exc.code != "concurrency_limit":
                raise
            delay = _concurrency_retry_delay(exc, combined, effective_deadline, delay, provider_id)
            continue
        return first, events, delay


def _tool_outcome(outcome: Any) -> tuple[Any, bool]:
    if isinstance(outcome, dict):
        content = outcome.get("content")
        is_error = bool(outcome.get("is_error"))
    else:
        content = outcome
        is_error = False
    if content is None:
        return [], is_error
    if isinstance(content, str):
        return [{"type": "text", "text": content}], is_error
    return content, is_error


def _translate_turn_stream(
    first: dict[str, Any],
    events: Iterator[dict[str, Any]],
    *,
    client: DaemonClient,
    provider_id: str,
    turn: AgentTurn,
) -> Generator[dict[str, Any], None, None]:
    result: dict[str, Any] | None = None
    since_tool: list[str] = []
    threads: list[threading.Thread] = []
    failures: list[AgentProviderError] = []
    stopping = threading.Event()

    def deliver(run_id: str, call_id: str, name: str, arguments: dict[str, Any]) -> None:
        try:
            outcome = turn.call_tool(call_id, name, arguments)
            content, is_error = _tool_outcome(outcome)
        except Exception as exc:  # noqa: BLE001 - the Agent receives the failure as the tool result
            logger.warning("Agent Provider tool call %s (%s) failed", call_id, name, exc_info=True)
            content = [{"type": "text", "text": str(exc)}]
            is_error = True
        if stopping.is_set():
            return
        try:
            client.tool_result(run_id, call_id, content, is_error=is_error, provider=provider_id)
        except AgentProviderError as exc:
            failures.append(exc)
            with suppress(AgentProviderError):
                client.cancel(run_id, provider=provider_id)
        except Exception as exc:  # noqa: BLE001 - a worker thread failure must reach the caller
            logger.warning("Agent Provider tool result delivery failed", exc_info=True)
            failures.append(
                AgentProviderError(
                    "provider_unavailable",
                    f"Agent Provider '{provider_id}' could not deliver a tool result: {exc}",
                    provider=provider_id,
                )
            )
            with suppress(AgentProviderError):
                client.cancel(run_id, provider=provider_id)

    try:
        current: dict[str, Any] | None = first
        while current is not None:
            event_type = current.get("type")
            if event_type == "text":
                text = current.get("text")
                if isinstance(text, str) and text:
                    since_tool.append(text)
                    yield {"type": "text", "text": text}
            elif event_type == "tool_call":
                call_id = str(current.get("call_id") or "")
                name = str(current.get("name") or "")
                raw_arguments = current.get("arguments")
                arguments = raw_arguments if isinstance(raw_arguments, dict) else {}
                run_id = str(current.get("run_id") or "")
                since_tool = []
                yield {"type": "tool_call", "id": call_id, "name": name, "arguments": arguments}
                # The tool starts once the consumer asks for the next event, so the
                # tool_call event is always delivered before its side effect.
                thread = threading.Thread(
                    target=deliver,
                    args=(run_id, call_id, name, arguments),
                    name="agent-provider-tool",
                    daemon=True,
                )
                threads.append(thread)
                thread.start()
            elif event_type == "result":
                result = current
                break
            try:
                current = next(events)
            except StopIteration:
                current = None
    except AgentProviderError as exc:
        if failures:
            raise failures[0] from exc
        raise
    finally:
        stopping.set()
        close = getattr(events, "close", None)
        if callable(close):
            close()
    if failures:
        raise failures[0]
    for thread in threads:
        thread.join(timeout=5.0)
    if result is not None:
        final_text = _result_text(result)
        streamed = "".join(since_tool)
        if not streamed:
            if final_text:
                yield {"type": "text", "text": final_text}
        elif streamed.strip() != final_text.strip():
            yield {"type": "final", "text": final_text}
        session = result.get("session")
        if isinstance(session, dict):
            session_id = session.get("id")
            harness_session_id = session.get("harness_session_id")
            if isinstance(session_id, str) and isinstance(harness_session_id, str):
                yield {
                    "type": "session",
                    "session": {"id": session_id, "harness_session_id": harness_session_id},
                }
        usage = _usage_from_daemon(result.get("usage"))
        if usage:
            yield {"type": "usage", "usage": usage}
    yield {"type": "done"}


def stream_turn(
    endpoint: Any,
    messages: list[dict[str, Any]],
    turn: AgentTurn,
    *,
    extra: dict[str, Any] | None = None,
    timeout: float | None = None,
    deadline: float | None = None,
    cancel_event: threading.Event | None = None,
) -> Generator[dict[str, Any], None, None]:
    """Run one conversation turn, executing its tool calls and posting their results."""
    provider = _agent_provider(endpoint)
    provider_id = provider.provider_id
    output_schema, effort = _run_options(extra)
    effective_deadline = _effective_deadline(timeout, deadline)
    combined, stop, monitor = _combined_cancel_event(None, cancel_event)
    delay = _CONCURRENCY_RETRY_INITIAL_SECONDS
    resume = turn.resume if (turn.resume and turn.session_id) else None
    retried = False
    system_prompt, prompt, images = _turn_prompt(messages, provider_id, resume=resume is not None)

    def retry_with_history(exc: AgentProviderError) -> bool:
        nonlocal retried, resume, system_prompt, prompt, images
        if exc.code != "session_not_found" or resume is None or retried:
            return False
        logger.info(
            "Agent Provider '%s' session %s was not found; retrying once with full history",
            provider_id,
            resume,
        )
        retried = True
        resume = None
        system_prompt, prompt, images = _turn_prompt(messages, provider_id, resume=False)
        return True

    try:
        with DaemonClient() as client:
            while True:
                def open_stream(remaining_timeout: float) -> Generator[dict[str, Any], None, None]:
                    session: dict[str, Any] | None = None
                    if turn.session_id:
                        session = {"id": turn.session_id}
                        if resume is not None:
                            session["resume"] = resume
                    return client.stream(
                        provider=provider_id,
                        model=endpoint.model,
                        prompt=prompt,
                        system_prompt=system_prompt or None,
                        output_schema=output_schema,
                        effort=effort,
                        timeout_sec=remaining_timeout,
                        max_turns=turn.max_turns,
                        images=images or None,
                        mode=turn.mode or None,
                        tools=turn.tools or None,
                        session=session,
                        cancel_event=combined,
                    )

                try:
                    first, events, delay = _next_stream_start(
                        provider_id=provider_id,
                        open_stream=open_stream,
                        combined=combined,
                        effective_deadline=effective_deadline,
                        delay=delay,
                    )
                except AgentProviderError as exc:
                    if retry_with_history(exc):
                        continue
                    raise
                if first is None or events is None:
                    return
                try:
                    yield from _translate_turn_stream(
                        first, events, client=client, provider_id=provider_id, turn=turn
                    )
                except AgentProviderError as exc:
                    if retry_with_history(exc):
                        continue
                    raise
                return
    finally:
        _stop_monitor(stop, monitor)


def _run_attempt(
    clerk_user_id: str | None,
    provider_id: str,
    model: str,
    prompt: str,
    system_prompt: str,
    output_schema: dict[str, Any] | None,
    effort: str | None,
    images: list[dict[str, str]],
) -> str:
    """Identity of one Agent Provider run; a retry of the same request recovers its outcome."""
    identity = json.dumps(
        {
            "clerk_user_id": clerk_user_id,
            "provider_id": provider_id,
            "model": model,
            "prompt": prompt,
            "system_prompt": system_prompt,
            "output_schema": output_schema,
            "effort": effort,
            "images": images,
        },
        sort_keys=True,
        ensure_ascii=False,
    )
    return f"agent-run:{hashlib.sha256(identity.encode('utf-8')).hexdigest()}"


def _remember_lost_run(attempt: str, exc: AgentProviderError) -> None:
    if exc.run_id is None:
        return
    try:
        paid_attempts.start_attempt(attempt, exc.run_id)
    except Exception:  # noqa: BLE001 - a failed write must not hide the run's error
        logger.warning("Could not remember the lost Agent Provider run for recovery", exc_info=True)


def _recover_run(
    client: DaemonClient,
    attempt: str,
    provider_id: str,
    combined: threading.Event,
    effective_deadline: float,
) -> dict[str, Any] | None:
    """Fetch the outcome of a run that was delivered before its connection dropped."""
    record = paid_attempts.read_attempt(attempt)
    if record is None:
        return None
    run_id = record.attempt_id
    state: dict[str, Any] = {}
    while True:
        try:
            state = client.status(run_id, provider=provider_id)
        except AgentProviderError as exc:
            if exc.code != "run_not_found":
                raise
            # The daemon restarted and forgot the run; a stale running state would keep polling.
            state = {}
        if state.get("status") != "running":
            break
        remaining = _remaining_timeout(provider_id, effective_deadline)
        if combined.wait(min(_RECOVERY_POLL_INTERVAL_SECONDS, remaining)):
            with suppress(AgentProviderError):
                client.cancel(run_id, provider=provider_id)
            raise _cancelled(provider_id)
    paid_attempts.clear_attempt(attempt, run_id)
    result = state.get("result")
    if not isinstance(result, dict):
        return None
    logger.info("Recovered finished Agent Provider run %s", run_id)
    return result


def _concurrency_retry_delay(
    exc: AgentProviderError,
    combined: threading.Event,
    effective_deadline: float,
    delay: float,
    provider_id: str,
) -> float:
    remaining = effective_deadline - time.monotonic()
    if remaining <= 0:
        raise exc
    if combined.wait(min(delay, remaining)):
        raise _cancelled(provider_id) from exc
    if effective_deadline - time.monotonic() <= 0:
        raise exc
    return min(delay * 2.0, _CONCURRENCY_RETRY_MAX_SECONDS)


def complete(
    endpoint: Any,
    messages: list[dict[str, Any]],
    *,
    extra: dict[str, Any] | None = None,
    timeout: float | None = None,
    deadline: float | None = None,
    cancel_event: threading.Event | None = None,
    task_id: str | None = None,
    clerk_user_id: str | None = None,
) -> dict[str, Any]:
    provider = _agent_provider(endpoint)
    system_prompt, prompt, images = _convert_messages(messages, provider.provider_id)
    output_schema, effort = _run_options(extra)
    attempt = _run_attempt(
        clerk_user_id,
        provider.provider_id,
        endpoint.model,
        prompt,
        system_prompt,
        output_schema,
        effort,
        images,
    )
    effective_deadline = _effective_deadline(timeout, deadline)
    combined, stop, monitor = _combined_cancel_event(task_id, cancel_event)
    delay = _CONCURRENCY_RETRY_INITIAL_SECONDS
    try:
        with DaemonClient() as client:
            recovered = _recover_run(client, attempt, provider.provider_id, combined, effective_deadline)
            if recovered is not None:
                return _completion_payload(recovered)
            while True:
                if combined.is_set():
                    raise _cancelled(provider.provider_id)
                remaining_timeout = _remaining_timeout(provider.provider_id, effective_deadline)
                try:
                    payload = client.run(
                        provider=provider.provider_id,
                        model=endpoint.model,
                        prompt=prompt,
                        system_prompt=system_prompt or None,
                        output_schema=output_schema,
                        effort=effort,
                        timeout_sec=remaining_timeout,
                        images=images or None,
                        cancel_event=combined,
                    )
                    break
                except AgentProviderError as exc:
                    if exc.code != "concurrency_limit":
                        _remember_lost_run(attempt, exc)
                        raise
                    delay = _concurrency_retry_delay(
                        exc, combined, effective_deadline, delay, provider.provider_id
                    )
        return _completion_payload(payload)
    finally:
        _stop_monitor(stop, monitor)


def stream(
    endpoint: Any,
    messages: list[dict[str, Any]],
    *,
    extra: dict[str, Any] | None = None,
    timeout: float | None = None,
    deadline: float | None = None,
    preview: bool = False,
    cancel_event: threading.Event | None = None,
    task_id: str | None = None,
    clerk_user_id: str | None = None,
) -> Generator[dict[str, Any], None, None]:
    provider = _agent_provider(endpoint)
    system_prompt, prompt, images = _convert_messages(messages, provider.provider_id)
    output_schema, effort = _run_options(extra)
    attempt = _run_attempt(
        clerk_user_id,
        provider.provider_id,
        endpoint.model,
        prompt,
        system_prompt,
        output_schema,
        effort,
        images,
    )
    effective_deadline = _effective_deadline(timeout, deadline)
    combined, stop, monitor = _combined_cancel_event(task_id, cancel_event)
    delay = _CONCURRENCY_RETRY_INITIAL_SECONDS
    try:
        with DaemonClient() as client:
            recovered = _recover_run(client, attempt, provider.provider_id, combined, effective_deadline)
            if recovered is not None:
                yield from _translate_stream(
                    {**recovered, "type": "result"}, iter(()), preview=preview
                )
                return
            def open_stream(remaining_timeout: float) -> Generator[dict[str, Any], None, None]:
                return client.stream(
                    provider=provider.provider_id,
                    model=endpoint.model,
                    prompt=prompt,
                    system_prompt=system_prompt or None,
                    output_schema=output_schema,
                    effort=effort,
                    timeout_sec=remaining_timeout,
                    images=images or None,
                    cancel_event=combined,
                )

            try:
                first, events, delay = _next_stream_start(
                    provider_id=provider.provider_id,
                    open_stream=open_stream,
                    combined=combined,
                    effective_deadline=effective_deadline,
                    delay=delay,
                )
            except AgentProviderError as exc:
                _remember_lost_run(attempt, exc)
                raise
            if first is None or events is None:
                return
            try:
                yield from _translate_stream(first, events, preview=preview)
            except AgentProviderError as exc:
                _remember_lost_run(attempt, exc)
                raise
            return
    finally:
        _stop_monitor(stop, monitor)
