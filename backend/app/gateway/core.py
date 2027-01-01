"""Gateway call orchestration: authorization, capabilities, call_id, logging, dispatch."""

from __future__ import annotations

import threading
import time
from collections.abc import Callable, Generator
from dataclasses import dataclass, replace
from typing import TYPE_CHECKING, Any
from uuid import uuid4

if TYPE_CHECKING:
    from .agent_provider import AgentTurn

from app.llm.endpoint_config_service import DEFAULT_MAX_OUTPUT_TOKENS
from app.shared.logger import get_logger

from . import protocols
from .billing import (
    STATUS_CANCELLED,
    STATUS_FAILED,
    STATUS_INTERRUPTED,
    STATUS_SUCCESS,
    CallAttribution,
    CallMeter,
    event_output_chars,
    failure_status,
    payload_output_chars,
    require_priced_model,
)
from .capabilities import (
    AGENT_PROTOCOL,
    Capability,
    messages_capability,
    require_messages_capability,
)
from .endpoints import (
    GatewayEndpoint,
    resolve_chat_endpoint,
    resolve_mineru_batch_endpoint,
    resolve_stt_endpoint,
)
from .errors import (
    AgentProviderError,
    GatewayError,
    GatewayRequestError,
    UpstreamError,
    classify_upstream_error,
)
from .mineru_batch import (
    MinerUBatchClient,
    MinerUNotConfiguredError,
    MinerUParseResult,
    MinerUPollTimeoutError,
)

logger = get_logger(__name__)


def new_call_id() -> str:
    return f"call_{uuid4().hex}"


def _usage_counts(usage: Any) -> dict[str, int]:
    if not isinstance(usage, dict):
        return {}
    prompt = usage.get("prompt_tokens", usage.get("input_tokens", 0))
    completion = usage.get("completion_tokens", usage.get("output_tokens", 0))
    total = usage.get("total_tokens", 0)
    counts: dict[str, int] = {}
    if isinstance(prompt, int):
        counts["prompt_tokens"] = prompt
    if isinstance(completion, int):
        counts["completion_tokens"] = completion
    if isinstance(total, int):
        counts["total_tokens"] = total
    return counts


def _log_call(
    *,
    endpoint: GatewayEndpoint,
    call_id: str,
    action: str,
    outcome: str,
    elapsed_ms: int,
    usage: dict[str, Any] | None = None,
    status_code: int | None = None,
    capability: str | None = None,
) -> None:
    fields: dict[str, Any] = {
        "call_id": call_id,
        "provider": endpoint.provider_id,
        "model": endpoint.model,
        "elapsed_ms": elapsed_ms,
    }
    if capability:
        fields["capability"] = capability
    if status_code is not None:
        fields["http_status_code"] = status_code
    fields.update(_usage_counts(usage))
    log = logger.error if outcome == "failure" else logger.info
    log(
        "Model gateway call recorded",
        extra={
            "event_domain": "llm",
            "event_action": action,
            "event_outcome": outcome,
            "fields": fields,
        },
    )


def _ensure_call_id(exc: GatewayError, call_id: str) -> GatewayError:
    if not exc.call_id:
        exc.call_id = call_id
    return exc


def _attach_call_id(payload: dict[str, Any], call_id: str) -> dict[str, Any]:
    usage = payload.get("usage")
    if not isinstance(usage, dict):
        usage = {}
        payload["usage"] = usage
    usage["call_id"] = call_id
    payload["call_id"] = call_id
    return payload


def _agent_capability_error(endpoint: GatewayEndpoint, capability: Capability) -> AgentProviderError | None:
    agent = endpoint.config.agent if endpoint.config is not None else None
    if agent is None:
        return None
    from app.llm.agent_provider_registry import agent_unsupported_reason

    reason = agent_unsupported_reason(agent, capability)
    if not reason:
        return None
    return AgentProviderError("capability_unsupported", reason, provider=agent.provider_id)


def _agent_attribution(endpoint: GatewayEndpoint, attribution: CallAttribution) -> CallAttribution:
    agent = endpoint.config.agent if endpoint.config is not None else None
    if agent is None:
        return attribution
    return replace(attribution, provider=agent.provider_id)


@dataclass(frozen=True)
class PreparedChat:
    """An authorized Endpoint bound to a capability; every call creates a fresh call_id.

    Every call is metered here: refused while the balance is negative, then
    recorded once whatever its outcome.
    """

    endpoint: GatewayEndpoint
    capability: Capability
    clerk_user_id: str
    attribution: CallAttribution

    @property
    def provider_id(self) -> str:
        return self.endpoint.provider_id

    @property
    def driver(self) -> str:
        return self.endpoint.driver

    @property
    def model(self) -> str:
        return self.endpoint.model

    @property
    def max_output_tokens(self) -> int | None:
        return self.endpoint.max_output_tokens

    @staticmethod
    def _capped_max_tokens(endpoint: GatewayEndpoint, max_tokens: int | None) -> int | None:
        cap = endpoint.max_output_tokens
        if cap is None:
            return max_tokens
        if max_tokens is None:
            return cap
        return min(max_tokens, cap)

    def output_token_budget(self, max_tokens: int | None) -> int:
        """Maximum output tokens the resolved endpoint can bill for this call."""
        capped = self._capped_max_tokens(self.endpoint, max_tokens)
        if capped is None:
            return DEFAULT_MAX_OUTPUT_TOKENS
        return max(1, capped)

    def _endpoint_for_model(self, model: str | None, call_id: str) -> GatewayEndpoint:
        if not model or not model.strip():
            return self.endpoint
        requested = model.strip()
        if requested == self.endpoint.model:
            return self.endpoint
        try:
            endpoint = resolve_chat_endpoint(
                self.clerk_user_id,
                self.endpoint.provider_id,
                requested,
                self.capability,
            )
            require_priced_model(endpoint.provider_id, endpoint.model)
        except GatewayError as exc:
            raise _ensure_call_id(exc, call_id) from exc
        return endpoint

    def _meter(
        self,
        endpoint: GatewayEndpoint,
        call_id: str,
        messages: list[dict[str, Any]],
        tools: list[dict[str, Any]] | None,
        max_tokens: int | None,
    ) -> CallMeter:
        return CallMeter(
            clerk_user_id=self.clerk_user_id,
            call_id=call_id,
            attribution=self.attribution,
            endpoint=endpoint.provider_id,
            capability=messages_capability(messages).value,
            model=endpoint.model,
            messages=messages,
            tools=tools,
            output_token_limit=max_tokens,
        )

    def complete(
        self,
        messages: list[dict[str, Any]],
        *,
        model: str | None = None,
        max_tokens: int | None = None,
        temperature: float = 0.7,
        tools: list[dict[str, Any]] | None = None,
        extra: dict[str, Any] | None = None,
        timeout: float | None = None,
        deadline: float | None = None,
        call_id: str | None = None,
        meter: CallMeter | None = None,
        cancel_event: threading.Event | None = None,
    ) -> dict[str, Any]:
        call_id = call_id or new_call_id()
        try:
            require_messages_capability(self.capability, messages)
        except GatewayError as exc:
            raise _ensure_call_id(exc, call_id) from exc
        endpoint = self._endpoint_for_model(model, call_id)
        if endpoint.protocol == AGENT_PROTOCOL and tools:
            refusal = _agent_capability_error(endpoint, Capability.TOOLS)
            if refusal is not None:
                raise _ensure_call_id(refusal, call_id)
        max_tokens = self._capped_max_tokens(endpoint, max_tokens)
        meter = meter or self._meter(endpoint, call_id, messages, tools, max_tokens)
        meter.admit()
        started = time.perf_counter()
        _log_call(
            endpoint=endpoint,
            call_id=call_id,
            action="gateway_chat_call",
            outcome="started",
            elapsed_ms=0,
            capability=self.capability.value,
        )
        meter.started = True
        try:
            if endpoint.protocol == "openai_chat":
                payload = protocols.openai_chat_complete(
                    endpoint,
                    messages,
                    call_id=call_id,
                    tools=tools,
                    max_tokens=max_tokens,
                    temperature=temperature,
                    extra=extra,
                    timeout=timeout,
                    deadline=deadline,
                )
            elif endpoint.protocol == "openai_responses":
                request_extra = dict(extra or {})
                request_tools = tools
                payload = protocols.openai_responses_complete(
                    endpoint,
                    messages,
                    call_id=call_id,
                    tools=request_tools,
                    max_tokens=max_tokens,
                    temperature=temperature,
                    extra=request_extra,
                    timeout=timeout,
                    deadline=deadline,
                )
            elif endpoint.protocol == AGENT_PROTOCOL:
                from . import agent_provider as agent_protocol

                payload = agent_protocol.complete(
                    endpoint,
                    messages,
                    extra=extra,
                    timeout=timeout,
                    deadline=deadline,
                    cancel_event=cancel_event,
                    task_id=self.attribution.task_id,
                    clerk_user_id=self.clerk_user_id,
                )
            else:
                raise GatewayRequestError(
                    f"Endpoint protocol {endpoint.protocol!r} does not support chat completions",
                    call_id=call_id,
                )
        except GatewayError as exc:
            _log_call(
                endpoint=endpoint,
                call_id=call_id,
                action="gateway_chat_call",
                outcome="failure",
                elapsed_ms=int((time.perf_counter() - started) * 1000),
                status_code=getattr(exc, "upstream_status", None),
                capability=self.capability.value,
            )
            meter.fail(failure_status(exc), getattr(exc, "usage", None))
            raise _ensure_call_id(exc, call_id) from exc
        except Exception as exc:  # noqa: BLE001 - normalize unexpected upstream failures
            meter.fail(STATUS_INTERRUPTED)
            wrapped = UpstreamError(
                "Model gateway call failed", call_id=call_id, upstream_error_kind=classify_upstream_error(str(exc))
            )
            _log_call(
                endpoint=endpoint,
                call_id=call_id,
                action="gateway_chat_call",
                outcome="failure",
                elapsed_ms=int((time.perf_counter() - started) * 1000),
                capability=self.capability.value,
            )
            raise wrapped from exc
        except BaseException:
            meter.fail(STATUS_CANCELLED)
            raise
        meter.finish(STATUS_SUCCESS, payload.get("usage"), output_chars=payload_output_chars(payload))
        _attach_call_id(payload, call_id)
        _log_call(
            endpoint=endpoint,
            call_id=call_id,
            action="gateway_chat_call",
            outcome="success",
            elapsed_ms=int((time.perf_counter() - started) * 1000),
            usage=payload.get("usage"),
            capability=self.capability.value,
        )
        return payload

    def stream(
        self,
        messages: list[dict[str, Any]],
        *,
        model: str | None = None,
        max_tokens: int | None = None,
        temperature: float = 0.7,
        tools: list[dict[str, Any]] | None = None,
        extra: dict[str, Any] | None = None,
        timeout: float | None = None,
        deadline: float | None = None,
        preview: bool = False,
        call_id: str | None = None,
        abort: protocols.StreamAbort | None = None,
        meter: CallMeter | None = None,
        cancel_event: threading.Event | None = None,
        agent_turn: AgentTurn | None = None,
    ) -> Generator[dict[str, Any], None, None]:
        """Yield provider events; `done` carries the credits charged as `amount`.

        For external Agent sources, `preview=True` forwards text deltas as they
        arrive and adds a `final` event when the final answer differs;
        `preview=False` emits the final answer as one `text` event.
        With `agent_turn`, an external Agent Endpoint runs one conversation turn
        with tools through `stream_turn` under this call's authorization, meter
        and call_id.
        """
        call_id = call_id or new_call_id()
        try:
            require_messages_capability(self.capability, messages)
        except GatewayError as exc:
            raise _ensure_call_id(exc, call_id) from exc
        endpoint = self._endpoint_for_model(model, call_id)
        if agent_turn is not None and endpoint.protocol != AGENT_PROTOCOL:
            raise _ensure_call_id(
                GatewayRequestError(
                    "Agent turns require an external Agent Provider Endpoint",
                    call_id=call_id,
                ),
                call_id,
            )
        if endpoint.protocol == AGENT_PROTOCOL and tools:
            refusal = _agent_capability_error(endpoint, Capability.TOOLS)
            if refusal is not None:
                raise _ensure_call_id(refusal, call_id)
        max_tokens = self._capped_max_tokens(endpoint, max_tokens)
        meter = meter or self._meter(endpoint, call_id, messages, tools, max_tokens)
        meter.admit()
        started = time.perf_counter()
        usage: dict[str, Any] = {}
        output_chars = 0
        _log_call(
            endpoint=endpoint,
            call_id=call_id,
            action="gateway_chat_stream",
            outcome="started",
            elapsed_ms=0,
            capability=self.capability.value,
        )
        events: Generator[dict[str, Any], None, None] | None = None
        try:
            if endpoint.protocol == "openai_chat":
                events = protocols.stream_openai_chat(
                    endpoint,
                    messages,
                    call_id=call_id,
                    tools=tools,
                    max_tokens=max_tokens,
                    temperature=temperature,
                    extra=extra,
                    timeout=timeout,
                    deadline=deadline,
                    abort=abort,
                )
            elif endpoint.protocol == "openai_responses":
                events = protocols.stream_openai_responses(
                    endpoint,
                    messages,
                    call_id=call_id,
                    tools=tools,
                    max_tokens=max_tokens,
                    temperature=temperature,
                    extra=extra,
                    timeout=timeout,
                    deadline=deadline,
                    abort=abort,
                )
            elif endpoint.protocol == AGENT_PROTOCOL:
                from . import agent_provider as agent_protocol

                if agent_turn is not None:
                    events = agent_protocol.stream_turn(
                        endpoint,
                        messages,
                        agent_turn,
                        extra=extra,
                        timeout=timeout,
                        deadline=deadline,
                        cancel_event=cancel_event,
                    )
                else:
                    events = agent_protocol.stream(
                        endpoint,
                        messages,
                        extra=extra,
                        timeout=timeout,
                        deadline=deadline,
                        preview=preview,
                        cancel_event=cancel_event,
                        task_id=self.attribution.task_id,
                        clerk_user_id=self.clerk_user_id,
                    )
            else:
                raise GatewayRequestError(
                    f"Endpoint protocol {endpoint.protocol!r} does not support streaming",
                    call_id=call_id,
                )
            meter.started = True
            for event in events:
                output_chars += event_output_chars(event)
                if event.get("type") == "usage" and isinstance(event.get("usage"), dict):
                    usage = event["usage"]
                    usage["call_id"] = call_id
                if event.get("type") == "done":
                    event["call_id"] = call_id
                    event["amount"] = float(meter.finish(STATUS_SUCCESS, usage, output_chars=output_chars))
                yield event
        except GatewayError as exc:
            if abort is not None and abort.aborted:
                return
            meter.fail(failure_status(exc), getattr(exc, "usage", None) or usage, output_chars=output_chars)
            _log_call(
                endpoint=endpoint,
                call_id=call_id,
                action="gateway_chat_stream",
                outcome="failure",
                elapsed_ms=int((time.perf_counter() - started) * 1000),
                status_code=getattr(exc, "upstream_status", None),
                capability=self.capability.value,
            )
            raise _ensure_call_id(exc, call_id) from exc
        except Exception as exc:  # noqa: BLE001
            if abort is not None and abort.aborted:
                return
            meter.fail(STATUS_INTERRUPTED, usage, output_chars=output_chars)
            wrapped = UpstreamError(
                "Model gateway stream failed", call_id=call_id, upstream_error_kind=classify_upstream_error(str(exc))
            )
            _log_call(
                endpoint=endpoint,
                call_id=call_id,
                action="gateway_chat_stream",
                outcome="failure",
                elapsed_ms=int((time.perf_counter() - started) * 1000),
                capability=self.capability.value,
            )
            raise wrapped from exc
        finally:
            close = getattr(events, "close", None)
            if callable(close):
                close()
            # A client disconnect, an abort or a cancelled task ends the call here.
            if meter.started and not meter.recorded:
                meter.fail(STATUS_CANCELLED, usage, output_chars=output_chars)
            if abort is not None and abort.aborted:
                _log_call(
                    endpoint=endpoint,
                    call_id=call_id,
                    action="gateway_chat_stream",
                    outcome="cancelled",
                    elapsed_ms=int((time.perf_counter() - started) * 1000),
                    capability=self.capability.value,
                )
        if abort is not None and abort.aborted:
            return
        if usage and not usage.get("call_id"):
            usage["call_id"] = call_id
        _log_call(
            endpoint=endpoint,
            call_id=call_id,
            action="gateway_chat_stream",
            outcome="success",
            elapsed_ms=int((time.perf_counter() - started) * 1000),
            usage=usage,
            capability=self.capability.value,
        )


def prepare_chat(
    clerk_user_id: str,
    provider_id: str | None,
    model: str | None,
    capability: Capability = Capability.CHAT,
    *,
    attribution: CallAttribution,
    call_id: str | None = None,
) -> PreparedChat:
    call_id = call_id or new_call_id()
    try:
        endpoint = resolve_chat_endpoint(clerk_user_id, provider_id, model, capability)
        require_priced_model(endpoint.provider_id, endpoint.model)
    except GatewayError as exc:
        raise _ensure_call_id(exc, call_id) from exc
    return PreparedChat(
        endpoint=endpoint,
        capability=capability,
        clerk_user_id=clerk_user_id,
        attribution=_agent_attribution(endpoint, attribution),
    )


def prepare_chat_from_config(
    clerk_user_id: str,
    config: Any,
    model: str | None,
    capability: Capability = Capability.CHAT,
    *,
    attribution: CallAttribution,
    call_id: str | None = None,
) -> PreparedChat:
    from .endpoints import endpoint_from_config

    call_id = call_id or new_call_id()
    try:
        endpoint = endpoint_from_config(clerk_user_id, config, model, capability)
        require_priced_model(endpoint.provider_id, endpoint.model)
    except GatewayError as exc:
        raise _ensure_call_id(exc, call_id) from exc
    return PreparedChat(
        endpoint=endpoint,
        capability=capability,
        clerk_user_id=clerk_user_id,
        attribution=_agent_attribution(endpoint, attribution),
    )


def complete_chat(
    clerk_user_id: str,
    provider_id: str | None,
    model: str | None,
    messages: list[dict[str, Any]],
    *,
    attribution: CallAttribution,
    capability: Capability = Capability.CHAT,
    max_tokens: int | None = None,
    temperature: float = 0.7,
    tools: list[dict[str, Any]] | None = None,
    extra: dict[str, Any] | None = None,
    timeout: float | None = None,
) -> dict[str, Any]:
    call_id = new_call_id()
    try:
        prepared = prepare_chat(
            clerk_user_id, provider_id, model, capability, attribution=attribution, call_id=call_id
        )
    except GatewayError as exc:
        raise _ensure_call_id(exc, call_id) from exc
    return prepared.complete(
        messages,
        max_tokens=max_tokens,
        temperature=temperature,
        tools=tools,
        extra=extra,
        timeout=timeout,
        call_id=call_id,
    )


def stream_chat(
    clerk_user_id: str,
    provider_id: str | None,
    model: str | None,
    messages: list[dict[str, Any]],
    *,
    attribution: CallAttribution,
    capability: Capability = Capability.CHAT,
    max_tokens: int | None = None,
    temperature: float = 0.7,
    tools: list[dict[str, Any]] | None = None,
    extra: dict[str, Any] | None = None,
    timeout: float | None = None,
) -> Generator[dict[str, Any], None, None]:
    call_id = new_call_id()
    try:
        prepared = prepare_chat(
            clerk_user_id, provider_id, model, capability, attribution=attribution, call_id=call_id
        )
    except GatewayError as exc:
        raise _ensure_call_id(exc, call_id) from exc
    yield from prepared.stream(
        messages,
        max_tokens=max_tokens,
        temperature=temperature,
        tools=tools,
        extra=extra,
        timeout=timeout,
        call_id=call_id,
    )


def _number(value: Any) -> float:
    return float(value) if isinstance(value, (int, float)) and not isinstance(value, bool) and value > 0 else 0.0


def _quantity_meter(
    clerk_user_id: str,
    call_id: str,
    attribution: CallAttribution,
    endpoint: GatewayEndpoint,
    capability: Capability,
    model: str,
) -> CallMeter:
    """Meter a call billed by seconds or pages; admits it before anything is sent."""
    meter = CallMeter(
        clerk_user_id=clerk_user_id,
        call_id=call_id,
        attribution=attribution,
        endpoint=endpoint.provider_id,
        capability=capability.value,
        model=model,
    )
    meter.admit()
    return meter


def _finish_quantity_failure(meter: CallMeter, status: str | None, unit: str) -> None:
    """Record a failed seconds or pages call, leaving the original failure to the caller."""
    if status is None:
        return
    try:
        meter.finish_quantity(status, unit=unit)
    except GatewayError:
        pass  # the meter logged it; the caller's own error propagates


def transcribe_audio(
    clerk_user_id: str,
    audio_path: str,
    *,
    attribution: CallAttribution,
    model: str | None = None,
    endpoint_id: str | None = None,
    response_format: str | None = None,
    language: str | None = None,
    timestamp_granularities: str | None = None,
    timeout: float | None = None,
    audio_seconds: float | None = None,
) -> dict[str, Any]:
    """Transcribe one audio file through the STT Endpoint and return provider JSON with call_id."""
    call_id = new_call_id()
    try:
        endpoint = resolve_stt_endpoint(clerk_user_id, model=model, endpoint_id=endpoint_id)
    except GatewayError as exc:
        raise _ensure_call_id(exc, call_id) from exc
    meter = _quantity_meter(
        clerk_user_id, call_id, attribution, endpoint, Capability.STT, model or endpoint.model
    )
    started = time.perf_counter()
    _log_call(
        endpoint=endpoint,
        call_id=call_id,
        action="gateway_stt_call",
        outcome="started",
        elapsed_ms=0,
        capability=Capability.STT.value,
    )
    try:
        result = protocols.audio_transcribe(
            endpoint,
            audio_path,
            call_id=call_id,
            model=model,
            response_format=response_format,
            language=language,
            timestamp_granularities=timestamp_granularities,
            timeout=timeout,
        )
    except GatewayError as exc:
        _log_call(
            endpoint=endpoint,
            call_id=call_id,
            action="gateway_stt_call",
            outcome="failure",
            elapsed_ms=int((time.perf_counter() - started) * 1000),
            status_code=getattr(exc, "upstream_status", None),
            capability=Capability.STT.value,
        )
        _finish_quantity_failure(meter, failure_status(exc), "seconds")
        raise _ensure_call_id(exc, call_id) from exc
    except FileNotFoundError:
        raise  # the audio was never read, so nothing was sent
    except Exception as exc:  # noqa: BLE001
        _finish_quantity_failure(meter, STATUS_INTERRUPTED, "seconds")
        wrapped = UpstreamError("STT gateway call failed", call_id=call_id)
        _log_call(
            endpoint=endpoint,
            call_id=call_id,
            action="gateway_stt_call",
            outcome="failure",
            elapsed_ms=int((time.perf_counter() - started) * 1000),
            capability=Capability.STT.value,
        )
        raise wrapped from exc
    except BaseException:
        _finish_quantity_failure(meter, STATUS_CANCELLED, "seconds")
        raise
    result["call_id"] = call_id
    usage = result.get("usage")
    if not isinstance(usage, dict):
        usage = {}
        result["usage"] = usage
    usage["call_id"] = call_id
    meter.finish_quantity(
        STATUS_SUCCESS,
        unit="seconds",
        quantity=(
            _number(result.get("duration"))
            or _number(usage.get("prompt_audio_seconds"))
            or _number(usage.get("seconds"))
            or _number(audio_seconds)
        ),
    )
    _log_call(
        endpoint=endpoint,
        call_id=call_id,
        action="gateway_stt_call",
        outcome="success",
        elapsed_ms=int((time.perf_counter() - started) * 1000),
        usage=usage,
        capability=Capability.STT.value,
    )
    return result


def mineru_batch_parse_pdf(
    clerk_user_id: str,
    pdf_data: bytes,
    pdf_file_name: str,
    *,
    attribution: CallAttribution,
    username: str | None = None,
    data_id: str | None = None,
    on_uploaded: Callable[[], None] | None = None,
) -> MinerUParseResult:
    """Authorize and run one PaperReader MinerU batch parse through the gateway."""
    call_id = new_call_id()
    try:
        endpoint = resolve_mineru_batch_endpoint(clerk_user_id, username=username)
    except GatewayError as exc:
        raise _ensure_call_id(exc, call_id) from exc
    meter = _quantity_meter(
        clerk_user_id, call_id, attribution, endpoint, Capability.DOCUMENT_PARSE, endpoint.model
    )
    started = time.perf_counter()
    _log_call(
        endpoint=endpoint,
        call_id=call_id,
        action="gateway_document_parse",
        outcome="started",
        elapsed_ms=0,
        capability=Capability.DOCUMENT_PARSE.value,
    )
    try:
        result = MinerUBatchClient(endpoint.api_key, base_url=endpoint.base_url).parse_pdf(
            pdf_data,
            pdf_file_name,
            data_id=data_id,
            on_uploaded=on_uploaded,
        )
    except Exception as exc:  # noqa: BLE001 - log the outcome, then re-raise the typed MinerU error
        _log_call(
            endpoint=endpoint,
            call_id=call_id,
            action="gateway_document_parse",
            outcome="failure",
            elapsed_ms=int((time.perf_counter() - started) * 1000),
            capability=Capability.DOCUMENT_PARSE.value,
        )
        if not isinstance(exc, MinerUNotConfiguredError):
            status = STATUS_INTERRUPTED if isinstance(exc, MinerUPollTimeoutError) else STATUS_FAILED
            _finish_quantity_failure(meter, status, "pages")
        raise
    except BaseException:
        _finish_quantity_failure(meter, STATUS_CANCELLED, "pages")
        raise
    meter.finish_quantity(STATUS_SUCCESS, unit="pages", quantity=result.pages)
    _log_call(
        endpoint=endpoint,
        call_id=call_id,
        action="gateway_document_parse",
        outcome="success",
        elapsed_ms=int((time.perf_counter() - started) * 1000),
        capability=Capability.DOCUMENT_PARSE.value,
    )
    return result
