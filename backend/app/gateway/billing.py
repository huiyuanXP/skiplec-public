"""Every billing rule of the model gateway.

One gateway call writes one usage event. The price is the USD price table times
``GATEWAY_PRICE_MARKUP``, cached tokens priced separately, with 100 credits to the
dollar; speech to text and document parsing are recorded at price 0. The hosted
edition refuses a call while the balance is negative and charges the ledger once
per ``call_id``; the self-hosted edition records usage with amount 0.

The compatibility endpoints additionally hold the worst-case cost before calling
upstream, so concurrent requests cannot all pass the balance gate.
"""

from __future__ import annotations

import json
import math
import time
from collections.abc import Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import asdict, dataclass
from datetime import UTC, datetime, timedelta
from decimal import ROUND_HALF_UP, Decimal
from typing import Any

from botocore.exceptions import BotoCoreError
from sqlalchemy.exc import SQLAlchemyError

from app.billing.token_service import TokenService
from app.billing.usage_record import STATUS_RECLAIMED, UsageRecord
from app.core.config import settings
from app.llm.model_source import agent_provider_id
from app.llm.pricing import model_price
from app.persistence.data_api import DataApiError
from app.persistence.outage import is_database_outage
from app.shared.logger import get_logger

from .capabilities import IMAGE_PART_TYPES, messages_capability
from .errors import (
    GatewayBillingError,
    GatewayError,
    GatewayRequestError,
    InsufficientBalanceError,
    ModelNotPricedError,
)

logger = get_logger(__name__)

CREDITS_PER_USD = Decimal(100)
AMOUNT_QUANTUM = Decimal("0.000001")
PLATFORM_PROVIDER_ID = "builtin"
# Stay within both the streaming Lambda's 60s settlement margin and CloudFront's 60s read timeout.
USAGE_WRITE_WAIT_SECONDS = 45.0
USAGE_WRITE_MAX_DELAY_SECONDS = 2.0

STATUS_SUCCESS = "success"
STATUS_FAILED = "failed"
STATUS_INTERRUPTED = "interrupted"
STATUS_CANCELLED = "cancelled"

GATEWAY_ACTION = "gateway"
GATEWAY_COMPAT_ACTION = "gateway_compat"
GATEWAY_COMPAT_RESERVE_ACTION = "gateway_compat_reserve"
ESTIMATED_CHARS_PER_TOKEN = 4
RESERVATION_IMAGE_PART_TOKENS = 4096
RESERVATION_NON_TEXT_PART_TOKENS = 4096
ESTIMATED_IMAGE_PART_TOKENS = 1024
ESTIMATED_NON_TEXT_PART_TOKENS = 1024
GATEWAY_COMPAT_STREAM_MAX_DURATION_SECONDS = float(
    settings.GATEWAY_COMPAT_STREAM_MAX_DURATION_SECONDS
)
RESERVATION_GRACE_SECONDS = 960.0
GATEWAY_COMPAT_RESERVATION_TTL_SECONDS = (
    GATEWAY_COMPAT_STREAM_MAX_DURATION_SECONDS + RESERVATION_GRACE_SECONDS
)
# The Provider (agent harness) behind Skiplec's own flows, Chat and Node agents.
BUILTIN_PROVIDER = "pi"


@dataclass
class _UsageObserver:
    metered: bool = False


_usage_observer: ContextVar[_UsageObserver | None] = ContextVar("gateway_usage_observer", default=None)


@contextmanager
def observe_usage() -> Iterator[_UsageObserver]:
    """Track metered usage across all calls in this scope, including nested scopes."""
    observer = _UsageObserver()
    token = _usage_observer.set(observer)
    try:
        yield observer
    finally:
        _usage_observer.reset(token)
        parent = _usage_observer.get()
        if observer.metered and parent is not None:
            parent.metered = True


@dataclass(frozen=True)
class CallAttribution:
    """What one gateway call was made for; usage is grouped by these values."""

    purpose: str
    plugin: str = ""  # empty for core features
    task_id: str | None = None
    provider: str = BUILTIN_PROVIDER  # empty when the caller's harness is unknown


@dataclass(frozen=True)
class TokenUsage:
    input_tokens: int = 0  # excludes cached tokens
    output_tokens: int = 0
    cache_read_tokens: int = 0
    cache_write_tokens: int = 0

    @property
    def prompt_tokens(self) -> int:
        return self.input_tokens + self.cache_read_tokens + self.cache_write_tokens

    @property
    def total_tokens(self) -> int:
        return self.prompt_tokens + self.output_tokens


def _non_negative_int(value: Any) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        return 0
    return value


def token_usage(usage: Any) -> TokenUsage:
    """Split one upstream usage object into separately priced token counts.

    ``prompt_tokens`` / Responses ``input_tokens`` include cached tokens; the
    Anthropic shape reports them beside ``input_tokens``. An upstream total never
    overrides the parts. Missing, non-numeric or negative values count as zero.
    """
    if not isinstance(usage, dict):
        return TokenUsage()
    details: dict[str, Any] = {}
    for key in ("prompt_tokens_details", "input_tokens_details"):
        if isinstance(usage.get(key), dict):
            details = usage[key]
    cache_read = _non_negative_int(
        usage.get("cache_read_input_tokens") or usage.get("cached_tokens") or details.get("cached_tokens")
    )
    cache_write = _non_negative_int(
        usage.get("cache_creation_input_tokens")
        or usage.get("cache_write_tokens")
        or details.get("cache_write_tokens")
        or details.get("cached_creation_tokens")
    )
    prompt = usage.get("prompt_tokens")
    anthropic = "cache_read_input_tokens" in usage or "cache_creation_input_tokens" in usage
    if prompt is None:
        prompt = usage.get("input_tokens", 0)
    input_tokens = _non_negative_int(prompt)
    if not (anthropic and usage.get("prompt_tokens") is None):
        cache_read = min(cache_read, input_tokens)
        cache_write = min(cache_write, input_tokens - cache_read)
        input_tokens -= cache_read + cache_write
    completion = usage.get("completion_tokens")
    if completion is None:
        completion = usage.get("output_tokens", 0)
    return TokenUsage(input_tokens, _non_negative_int(completion), cache_read, cache_write)


def agent_token_usage(usage: Any) -> tuple[int | None, int | None, int | None, int | None]:
    """The token counts an Agent Provider reported: input, output, cache read and cache write.

    Unreported, non-numeric or negative values stay None so they remain distinct
    from a reported zero.
    """
    if not isinstance(usage, dict):
        return None, None, None, None

    def reported(value: Any) -> int | None:
        if isinstance(value, bool) or not isinstance(value, (int, float)) or value < 0:
            return None
        return int(value)

    return (
        reported(usage.get("input_tokens")),
        reported(usage.get("output_tokens")),
        reported(usage.get("cache_read_input_tokens")),
        reported(usage.get("cache_creation_input_tokens")),
    )


def failure_status(exc: GatewayError) -> str | None:
    """How a failed call is recorded; None when nothing was sent."""
    if isinstance(exc, GatewayRequestError):
        return None
    upstream_status = getattr(exc, "upstream_status", None)
    if not exc.reached_upstream or (upstream_status is not None and not 200 <= upstream_status < 300):
        return STATUS_FAILED
    return STATUS_INTERRUPTED


def event_output_chars(event: dict[str, Any]) -> int:
    """Characters one stream event adds to the output, for usage-less estimates."""
    event_type = event.get("type")
    if event_type == "text":
        return len(str(event.get("text") or ""))
    if event_type == "tool_start":
        return len(str(event.get("name") or ""))
    if event_type == "tool_args":
        return len(str(event.get("delta") or ""))
    return 0


def payload_output_chars(payload: dict[str, Any] | None) -> int:
    """Output characters of one non-streaming completion."""
    if not isinstance(payload, dict):
        return 0
    chars = 0
    for choice in payload.get("choices") or []:
        if not isinstance(choice, dict):
            continue
        message = choice.get("message") or {}
        if not isinstance(message, dict):
            continue
        content = message.get("content")
        if isinstance(content, str):
            chars += len(content)
        for tool_call in message.get("tool_calls") or []:
            if not isinstance(tool_call, dict):
                continue
            function = tool_call.get("function") or {}
            if isinstance(function, dict):
                chars += len(str(function.get("name") or ""))
                chars += len(str(function.get("arguments") or ""))
    return chars


def _credits(usd_per_million_times_tokens: Decimal) -> Decimal:
    markup = Decimal(str(settings.GATEWAY_PRICE_MARKUP))
    credits = usd_per_million_times_tokens / Decimal(1_000_000) * CREDITS_PER_USD * markup
    return credits.quantize(AMOUNT_QUANTUM, rounding=ROUND_HALF_UP)


def charge_for(model: str, tokens: TokenUsage) -> Decimal:
    """Credits one call costs the account; 0 in the self-hosted edition."""
    if settings.is_local_mode:
        return Decimal(0)
    price = model_price(model, tokens.prompt_tokens)
    if price is None:
        return Decimal(0)
    return _credits(
        tokens.input_tokens * Decimal(str(price.input))
        + tokens.output_tokens * Decimal(str(price.output))
        + tokens.cache_read_tokens * Decimal(str(price.cache_read))
        + tokens.cache_write_tokens * Decimal(str(price.cache_write))
    )


def require_priced_model(provider_id: str, model: str, call_id: str | None = None) -> None:
    """The platform Endpoint only serves models the price table knows."""
    if settings.is_local_mode or provider_id != PLATFORM_PROVIDER_ID:
        return
    if model_price(model) is None:
        raise ModelNotPricedError(f"Model {model!r} has no price and is unavailable", call_id=call_id)


def negative_balance(clerk_user_id: str) -> float | None:
    """The account balance when it blocks new work (below zero), else None."""
    if settings.is_local_mode:
        return None
    balance = TokenService().get_account_balance(clerk_user_id)
    return balance if balance is not None and balance < 0 else None


def require_non_negative_balance(clerk_user_id: str, call_id: str | None = None) -> None:
    if negative_balance(clerk_user_id) is not None:
        raise InsufficientBalanceError("Insufficient token balance for this request", call_id=call_id)


# What a balance read raises while the database is away, on SQLAlchemy and on the RDS Data API.
_DATABASE_ERRORS = (SQLAlchemyError, DataApiError, BotoCoreError)


def balance_refusal(clerk_user_id: str | None) -> InsufficientBalanceError | None:
    """The refusal behind a model call that just failed, or None when the balance did not cause it.

    The outage that failed the call can fail this read too. An unreadable balance counts as no refusal, so
    the caller keeps its own failure handling and the content already paid for; the gateway still checks the
    balance before it sends any further call.
    """
    if not clerk_user_id:
        return None
    try:
        require_non_negative_balance(clerk_user_id)
    except InsufficientBalanceError as refusal:
        return refusal
    except _DATABASE_ERRORS:
        logger.warning("Balance unreadable after a failed model call", exc_info=True)
    return None


def _sanitize_content_part(part: Any, counts: list[int]) -> Any:
    """Replace binary or non-text content payloads with a counted placeholder."""
    if not isinstance(part, dict):
        return part
    part_type = part.get("type")
    if part_type in IMAGE_PART_TYPES:
        counts[0] += 1
        return {"type": part_type}
    if isinstance(part_type, str) and part_type != "text":
        counts[1] += 1
        return {"type": part_type}
    return part


def _sanitized_prompt_payload(
    messages: list[dict[str, Any]],
    tools: list[dict[str, Any]] | None,
) -> tuple[dict[str, Any], list[int]]:
    """Serializable prompt input with counted non-text placeholders.

    Returns the sanitized payload and ``[image_parts, other_non_text_parts]``.
    Image, audio, file and document payloads never enter the prompt size; each
    counts as one fixed-budget part instead.
    """
    counts = [0, 0]
    sanitized_messages: list[Any] = []
    for message in messages:
        if not isinstance(message, dict):
            sanitized_messages.append(message)
            continue
        copied = dict(message)
        content = message.get("content")
        if isinstance(content, list):
            copied["content"] = [_sanitize_content_part(part, counts) for part in content]
        sanitized_messages.append(copied)
    payload: dict[str, Any] = {"messages": sanitized_messages}
    if tools:
        payload["tools"] = tools
    return payload, counts


def _serialized_prompt_json(payload: dict[str, Any], fallback: Any) -> str:
    try:
        return json.dumps(payload, ensure_ascii=False, default=str)
    except (TypeError, ValueError):
        return str(fallback)


def prompt_character_count(messages: list[dict[str, Any]], tools: list[dict[str, Any]] | None = None) -> int:
    """Serialized size of the sanitized prompt input used when usage is omitted."""
    payload, _counts = _sanitized_prompt_payload(messages, tools)
    return len(_serialized_prompt_json(payload, messages))


def estimate_prompt_tokens(messages: list[dict[str, Any]], tools: list[dict[str, Any]] | None = None) -> int:
    """Estimated prompt tokens for usage-less calls; capped by the reservation bound.

    Sized from the sanitized text with a realistic fixed budget per image or
    other non-text part, then clamped to the conservative reservation upper
    bound so an interrupted call is never charged beyond what was reserved.
    """
    payload, counts = _sanitized_prompt_payload(messages, tools)
    text_chars = len(_serialized_prompt_json(payload, messages))
    estimated = max(
        1,
        math.ceil(text_chars / ESTIMATED_CHARS_PER_TOKEN)
        + counts[0] * ESTIMATED_IMAGE_PART_TOKENS
        + counts[1] * ESTIMATED_NON_TEXT_PART_TOKENS,
    )
    return min(estimated, prompt_reservation_tokens(messages, tools))


def prompt_reservation_tokens(messages: list[dict[str, Any]], tools: list[dict[str, Any]] | None = None) -> int:
    """Conservative prompt token upper bound used to reserve worst-case cost.

    Text is bounded by its UTF-8 byte length (tokens never exceed bytes), while
    each image or other non-text part contributes a fixed budget instead of its
    base64 or binary payload size.
    """
    payload, counts = _sanitized_prompt_payload(messages, tools)
    text_bytes = len(_serialized_prompt_json(payload, messages).encode("utf-8"))
    return max(
        1,
        text_bytes
        + counts[0] * RESERVATION_IMAGE_PART_TOKENS
        + counts[1] * RESERVATION_NON_TEXT_PART_TOKENS,
    )


def estimate_output_tokens(output_chars: int) -> int:
    """Estimated completion tokens from characters already emitted to the caller."""
    return math.ceil(max(0, output_chars) / ESTIMATED_CHARS_PER_TOKEN)


class CallMeter:
    """Admit one upstream call and record it exactly once."""

    ledger_action = GATEWAY_ACTION

    def __init__(
        self,
        *,
        clerk_user_id: str,
        call_id: str,
        attribution: CallAttribution,
        endpoint: str,
        capability: str,
        model: str,
        messages: list[dict[str, Any]] | None = None,
        tools: list[dict[str, Any]] | None = None,
        output_token_limit: int | None = None,
        wait_seconds: float | None = None,
    ) -> None:
        self.clerk_user_id = clerk_user_id
        self.call_id = call_id
        self.attribution = attribution
        self.endpoint = endpoint
        self.capability = capability
        self.model = model
        self.messages = messages or []
        self.tools = tools
        self.output_token_limit = output_token_limit
        self.started = False  # the upstream request has been sent
        self.recorded = False
        self.amount = Decimal(0)
        self._pending: UsageRecord | None = None
        self._wait_seconds = USAGE_WRITE_WAIT_SECONDS if wait_seconds is None else wait_seconds
        self._write_deadline: float | None = None
        self._gave_up: BaseException | None = None  # what ended the wait for the database
        self._logged_outcomes: set[str] = set()
        self.agent_call = agent_provider_id(endpoint) is not None

    @property
    def ledger_key(self) -> str:
        return f"{self.ledger_action}:{self.call_id}"

    def admit(self) -> None:
        """Reject a call the account may not make, before anything is sent."""
        require_non_negative_balance(self.clerk_user_id, self.call_id)

    def _prompt_estimate(self) -> int:
        return estimate_prompt_tokens(self.messages, self.tools)

    def _record(self, status: str, **values: Any) -> UsageRecord:
        return UsageRecord(
            call_id=self.call_id,
            clerk_user_id=self.clerk_user_id,
            purpose=self.attribution.purpose,
            plugin=self.attribution.plugin,
            task_id=self.attribution.task_id,
            provider=self.attribution.provider,
            endpoint=self.endpoint,
            capability=self.capability,
            model=self.model,
            status=status,
            **values,
        )

    def _agent_token_record(self, status: str, usage: Any) -> UsageRecord:
        """Record the Agent Provider's reported counts at zero amount without estimation."""
        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens = agent_token_usage(usage)
        quantity = sum(
            value
            for value in (input_tokens, output_tokens, cache_read_tokens, cache_write_tokens)
            if value is not None
        )
        return self._record(
            status,
            unit="tokens",
            quantity=Decimal(quantity),
            input_tokens=input_tokens,
            output_tokens=output_tokens,
            cache_read_tokens=cache_read_tokens,
            cache_write_tokens=cache_write_tokens,
            amount=Decimal(0),
            estimated=False,
        )

    def _token_record(self, status: str, usage: Any, output_chars: int) -> UsageRecord:
        """Price the upstream usage, estimating whatever an unfinished call did not report."""
        if self.agent_call:
            return self._agent_token_record(status, usage)
        tokens = TokenUsage() if status == STATUS_FAILED else token_usage(usage)
        estimated = False
        if status != STATUS_FAILED:
            missing = tokens.total_tokens <= 0
            if missing:
                tokens = TokenUsage(input_tokens=self._prompt_estimate())
                estimated = True
            if missing or tokens.output_tokens <= 0 or status != STATUS_SUCCESS:
                output = estimate_output_tokens(output_chars)
                if self.output_token_limit is not None:
                    output = min(output, self.output_token_limit)
                if output > tokens.output_tokens:
                    tokens = TokenUsage(
                        tokens.input_tokens, output, tokens.cache_read_tokens, tokens.cache_write_tokens
                    )
                    estimated = True
        return self._record(
            status,
            unit="tokens",
            quantity=Decimal(tokens.total_tokens),
            input_tokens=tokens.input_tokens,
            output_tokens=tokens.output_tokens,
            cache_read_tokens=tokens.cache_read_tokens,
            cache_write_tokens=tokens.cache_write_tokens,
            amount=charge_for(self.model, tokens),
            estimated=estimated,
        )

    def _write(self, record: UsageRecord) -> Decimal:
        observer = _usage_observer.get()
        if observer is not None and record.quantity > 0:
            observer.metered = True
        charged = TokenService().record_usage(
            record,
            ledger_key=self.ledger_key,
            action_type=self._action_type(record),
        )
        logger.info(
            "Gateway usage recorded",
            extra={
                "event_domain": "billing",
                "event_action": "gateway_usage_record",
                "event_outcome": "success",
                "fields": {
                    "call_id": record.call_id,
                    "model": record.model,
                    "purpose": record.purpose,
                    "status": record.status,
                    "amount": float(charged),
                },
            },
        )
        return charged

    def _action_type(self, record: UsageRecord) -> str:
        return record.purpose

    def _log_write_error(self, record: UsageRecord, *, waiting: bool = False) -> None:
        # Stream cleanup may submit the same record again after a failed settlement.
        outcome = "retry" if waiting else "failure"
        if outcome in self._logged_outcomes:
            return
        self._logged_outcomes.add(outcome)
        log = logger.warning if waiting else logger.error
        log(
            "Gateway usage recording waiting for database recovery" if waiting else "Gateway usage recording failed",
            exc_info=True,
            extra={
                "event_domain": "billing",
                "event_action": "gateway_usage_record",
                "event_outcome": outcome,
                "fields": {**asdict(record), "amount": float(record.amount), "quantity": float(record.quantity)},
            },
        )

    def _commit(self, record: UsageRecord) -> Decimal:
        # A stream can be cancelled while its success record is waiting for the database.
        if self._pending is None:
            self._pending = record
        record = self._pending
        if self._gave_up is not None:
            # Stream cleanup settles again; more writes would run past the caller's read timeout.
            raise GatewayBillingError("Model gateway billing failed", call_id=record.call_id) from self._gave_up
        delay = 0.0
        while not self.recorded:
            try:
                self.amount = self._write(record)
                break
            except Exception as exc:
                now = time.monotonic()
                if self._write_deadline is None:
                    self._write_deadline = now + self._wait_seconds
                if delay == 0:
                    # An immediate idempotent retry covers a lost commit acknowledgement.
                    delay = 0.25
                    continue
                remaining = self._write_deadline - now
                outage = is_database_outage(exc)
                if remaining <= 0 or not outage:
                    self._log_write_error(record)
                    if settings.is_local_mode:
                        self.amount = Decimal(0)
                        break
                    if outage:
                        self._gave_up = exc
                    raise GatewayBillingError("Model gateway billing failed", call_id=record.call_id) from exc
                self._log_write_error(record, waiting=True)
                try:
                    time.sleep(min(delay, remaining))
                except BaseException as interruption:
                    # Shutdown must propagate through stream cleanup without another write.
                    self._gave_up = interruption
                    self._log_write_error(record)
                    raise
                delay = min(delay * 2, USAGE_WRITE_MAX_DELAY_SECONDS)
        self.recorded = True
        return self.amount

    def finish(self, status: str, usage: Any = None, *, output_chars: int = 0) -> Decimal:
        """Record a token call once and return the credits charged."""
        if self.recorded:
            return self.amount
        return self._commit(self._pending or self._token_record(status, usage, output_chars))

    def finish_quantity(self, status: str, *, unit: str, quantity: float = 0) -> None:
        """Record a call billed by another unit (seconds, pages); its unit price is 0."""
        if not self.recorded:
            self._commit(
                self._record(
                    status,
                    unit=unit,
                    quantity=Decimal(str(round(quantity, 3))),
                    input_tokens=0,
                    output_tokens=0,
                    cache_read_tokens=0,
                    cache_write_tokens=0,
                )
            )

    def fail(self, status: str | None, usage: Any = None, *, output_chars: int = 0) -> None:
        """Record a call that did not succeed, leaving the original failure to the caller.

        A None status means nothing was sent, so nothing is recorded.
        """
        if status is None:
            self.started = False
            return
        try:
            self.finish(status, usage, output_chars=output_chars)
        except GatewayBillingError:
            pass  # The caller's own error takes precedence over the logged billing failure.


class CompatBilling(CallMeter):
    """A compatibility endpoint call: its worst-case cost is already held."""

    ledger_action = GATEWAY_COMPAT_ACTION

    def __init__(self, *, prompt_tokens: int, **kwargs: Any) -> None:
        super().__init__(**kwargs)
        self.prompt_tokens = prompt_tokens

    def admit(self) -> None:
        """The reservation already passed the balance gate."""

    def _prompt_estimate(self) -> int:
        return self.prompt_tokens

    def _action_type(self, record: UsageRecord) -> str:
        return GATEWAY_COMPAT_ACTION

    def settle(self, usage: Any, output_chars: int = 0, *, stream_done: bool = True) -> None:
        """Close the call from the route: a no-op once the gateway has recorded it.

        A route that ends before the upstream request releases the hold.
        """
        if self.recorded:
            return
        if not self.started and self._pending is None:
            if not settings.is_local_mode:
                TokenService().release(self.ledger_key)
            return
        self.finish(STATUS_SUCCESS if stream_done else STATUS_CANCELLED, usage, output_chars=output_chars)


def _compat_meter(
    prepared: Any,
    messages: list[dict[str, Any]],
    tools: list[dict[str, Any]] | None,
    call_id: str,
    output_token_limit: int,
) -> CompatBilling:
    return CompatBilling(
        clerk_user_id=prepared.clerk_user_id,
        call_id=call_id,
        attribution=prepared.attribution,
        endpoint=prepared.provider_id,
        capability=messages_capability(messages).value,
        model=prepared.model,
        messages=messages,
        tools=tools,
        output_token_limit=output_token_limit,
        prompt_tokens=estimate_prompt_tokens(messages, tools),
    )


def tracker_for_call(
    prepared: Any,
    messages: list[dict[str, Any]],
    tools: list[dict[str, Any]] | None,
    call_id: str,
    *,
    max_tokens: int | None = None,
) -> CompatBilling:
    """Build settlement state for one compatibility stream without another preflight."""
    return _compat_meter(prepared, messages, tools, call_id, prepared.output_token_budget(max_tokens))


def reservation_amount(model: str, prompt_tokens: int, output_tokens: int) -> Decimal:
    """Worst-case credits: every prompt token at the dearest input rate."""
    if settings.is_local_mode:
        return Decimal(0)
    price = model_price(model, prompt_tokens)
    if price is None:
        return Decimal(0)
    return _credits(
        prompt_tokens * Decimal(str(max(price.input, price.cache_write)))
        + output_tokens * Decimal(str(price.output))
    )


def begin_compat_billing(
    prepared: Any,
    messages: list[dict[str, Any]],
    tools: list[dict[str, Any]] | None,
    call_id: str,
    *,
    max_tokens: int | None = None,
) -> CompatBilling:
    """Hold the call's worst-case cost and return its settlement tracker."""
    output_tokens = prepared.output_token_budget(max_tokens)
    meter = _compat_meter(prepared, messages, tools, call_id, output_tokens)
    if settings.is_local_mode:
        return meter
    reserved_prompt_tokens = prompt_reservation_tokens(messages, tools)
    fields = {
        "clerk_user_id": meter.clerk_user_id,
        "call_id": call_id,
        "model": meter.model,
        "prompt_tokens": reserved_prompt_tokens,
        "completion_tokens": output_tokens,
    }
    try:
        reserved = negative_balance(meter.clerk_user_id) is None and TokenService().reserve(
            meter.clerk_user_id,
            reservation_amount(meter.model, reserved_prompt_tokens, output_tokens),
            ledger_key=meter.ledger_key,
            action_type=GATEWAY_COMPAT_RESERVE_ACTION,
            metadata={
                "call_id": call_id,
                "model": meter.model,
                "provider": meter.attribution.provider,
                "endpoint": meter.endpoint,
                "capability": meter.capability,
                "purpose": meter.attribution.purpose,
                "plugin": meter.attribution.plugin,
                "prompt_tokens": reserved_prompt_tokens,
                "completion_tokens": output_tokens,
                "estimated_prompt_tokens": meter.prompt_tokens,
            },
        )
    except Exception as exc:  # noqa: BLE001 - surface reservation backend failures before upstream work
        logger.error(
            "Gateway compatibility reservation failed",
            exc_info=True,
            extra={
                "event_domain": "billing",
                "event_action": "gateway_compat_reserve",
                "event_outcome": "failure",
                "fields": fields,
            },
        )
        raise GatewayError("Token balance reservation failed", call_id=call_id, status_code=503) from exc
    if not reserved:
        logger.warning(
            "Gateway compatibility request rejected for insufficient balance",
            extra={
                "event_domain": "billing",
                "event_action": "gateway_compat_reserve",
                "event_outcome": "rejected",
                "fields": fields,
            },
        )
        raise InsufficientBalanceError("Insufficient token balance for this request", call_id=call_id)
    return meter


def _reclaimed_meters(reservations: list[Any]) -> Iterator[CompatBilling]:
    for reservation in reservations:
        metadata = reservation.metadata
        estimated = metadata.get("estimated_prompt_tokens")
        if not isinstance(estimated, int) or isinstance(estimated, bool) or estimated <= 0:
            estimated = _non_negative_int(metadata.get("prompt_tokens"))
        yield CompatBilling(
            clerk_user_id=reservation.clerk_user_id,
            call_id=reservation.ledger_key.split(":", 1)[-1],
            attribution=CallAttribution(
                str(metadata.get("purpose") or GATEWAY_COMPAT_ACTION),
                str(metadata.get("plugin") or ""),
                provider=str(metadata.get("provider") or ""),
            ),
            endpoint=str(metadata.get("endpoint") or ""),
            capability=str(metadata.get("capability") or ""),
            model=reservation.model,
            prompt_tokens=max(1, estimated),
            wait_seconds=0,  # The next sweep retries every unsettled row.
        )


def reclaim_expired_compat_reservations(
    now: datetime | None = None,
    *,
    limit: int = 500,
    deadline: float | None = None,
) -> int:
    """Settle abandoned compatibility reservations after the stream duration budget.

    The reservation outlives the maximum stream duration by a safety margin, so
    active long streams are never reclaimed. Reservations left behind by a
    killed process, an unstarted stream or a failed settlement are charged at the
    stored prompt estimate, releasing the reserved output budget. A later real
    settlement charging more tops up the difference. Past ``deadline`` (a
    ``time.monotonic()`` value) the run finishes the row it is on and stops before
    the next one; the next run settles the rest.
    """
    if settings.is_local_mode:
        return 0
    current = now or datetime.now(UTC)
    if current.tzinfo is not None:
        current = current.astimezone(UTC).replace(tzinfo=None)
    cutoff = current - timedelta(seconds=GATEWAY_COMPAT_RESERVATION_TTL_SECONDS)
    reclaimed = 0
    failures: list[Exception] = []
    try:
        reservations = TokenService().list_expired_reservations(
            cutoff, reserve_action=GATEWAY_COMPAT_RESERVE_ACTION, limit=limit
        )
    except Exception:  # noqa: BLE001 - periodic callers surface the failure for retry
        logger.error(
            "Gateway compatibility reservation reclaim failed",
            exc_info=True,
            extra={
                "event_domain": "billing",
                "event_action": "gateway_compat_reclaim",
                "event_outcome": "failure",
                "fields": {"cutoff": cutoff.isoformat(), "limit": limit},
            },
        )
        raise
    for meter in _reclaimed_meters(reservations):
        if deadline is not None and time.monotonic() >= deadline:
            logger.warning(
                "Expired reservation reclaim stopped at its time budget after %d settled, %d failed",
                reclaimed,
                len(failures),
                extra={
                    "event_domain": "billing",
                    "event_action": "gateway_compat_reclaim",
                    "event_outcome": "time_budget",
                    "fields": {"reclaimed": reclaimed, "failed": len(failures)},
                },
            )
            break
        try:
            tokens = TokenUsage(input_tokens=meter.prompt_tokens)
            meter._commit(
                meter._record(
                    STATUS_RECLAIMED,
                    quantity=Decimal(tokens.total_tokens),
                    input_tokens=tokens.input_tokens,
                    output_tokens=tokens.output_tokens,
                    cache_read_tokens=tokens.cache_read_tokens,
                    cache_write_tokens=tokens.cache_write_tokens,
                    amount=charge_for(meter.model, tokens),
                    estimated=True,
                )
            )
        except Exception as exc:  # noqa: BLE001 - finish the remaining rows before surfacing failures
            failures.append(exc)
            continue
        reclaimed += 1
    if failures:
        raise RuntimeError(f"Failed to reclaim {len(failures)} expired reservation(s)") from failures[-1]
    if reclaimed:
        logger.info(
            "Gateway compatibility reservations reclaimed",
            extra={
                "event_domain": "billing",
                "event_action": "gateway_compat_reclaim",
                "event_outcome": "success",
                "fields": {"reclaimed": reclaimed, "cutoff": cutoff.isoformat()},
            },
        )
    return reclaimed
