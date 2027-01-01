"""Business hooks and the shared projection of a turn's event stream."""

from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from typing import Any, Literal, Protocol

from app.agent_sessions.store import Turn
from app.core.config import settings
from app.gateway.billing import CallAttribution
from app.gateway.errors import (
    AgentProviderError,
    CapabilityMismatchError,
    EndpointNotConfiguredError,
    GatewayAuthError,
    GatewayError,
    GatewayNotFoundError,
    GatewayRequestError,
    InsufficientBalanceError,
    ModelNotPricedError,
    SttNotReadyError,
    find_upstream_rejection,
)
from app.llm.endpoint_config_service import DispatchSelectionError, EndpointNotFoundError
from app.persistence.access_tokens import WriteTier

# Failures the user can fix in Settings or the attempt/request data; other gateway errors are upstream or internal.
_USER_FIXABLE_GATEWAY_ERRORS = (
    GatewayAuthError,
    GatewayRequestError,
    CapabilityMismatchError,
    EndpointNotConfiguredError,
    SttNotReadyError,
    GatewayNotFoundError,
    ModelNotPricedError,
)


@dataclass(frozen=True, slots=True)
class TurnTool:
    name: str
    label: str
    operation: str
    bound: dict[str, Any]
    empty_text: str | None = None


@dataclass(frozen=True, slots=True)
class TurnPlan:
    system: str
    messages: list[dict[str, Any]]
    endpoint_id: str | None
    model: str
    accepts_images: bool
    max_tokens: int
    temperature: float
    max_turns: int
    max_tool_result_chars: int
    max_context_chars: int
    attribution: CallAttribution
    effort: str | None = None
    tools: list[TurnTool] = field(default_factory=list)
    workspaces: frozenset[str] = frozenset()
    meta: dict[str, Any] = field(default_factory=dict)
    scopes: frozenset[str] | None = None
    write_tier: WriteTier = "read"
    context: Any = None
    mode: str | None = None
    session_id: str | None = None
    resume: str | None = None


@dataclass(frozen=True, slots=True)
class TurnOutcome:
    status: Literal["completed", "stopped", "failed"]
    content: str
    steps: list[dict[str, Any]]
    meta: dict[str, Any]
    usage: dict[str, Any] | None = None
    error: str | None = None
    error_kind: str | None = None
    client_error: bool = False
    output_truncated: bool = False
    save_error: str | None = None


class TurnRejected(Exception):
    def __init__(self, message: str, *, error_kind: str | None = None, client_error: bool = True):
        super().__init__(message)
        self.message = message
        self.error_kind = error_kind
        self.client_error = client_error


def provider_rejection(error: Exception) -> TurnRejected | None:
    rejection = find_upstream_rejection(error)
    if rejection is not None:
        return TurnRejected(rejection.message)
    if isinstance(error, InsufficientBalanceError):
        return TurnRejected(error.message, error_kind="insufficient_tokens")
    if isinstance(error, AgentProviderError):
        return TurnRejected(error.message)
    if not settings.is_local_mode:
        return None
    if isinstance(error, GatewayError):
        # UpstreamError.detail stays in the gateway log; only the safe message reaches the turn.
        return TurnRejected(error.message, client_error=isinstance(error, _USER_FIXABLE_GATEWAY_ERRORS))
    if isinstance(error, (DispatchSelectionError, EndpointNotFoundError)):
        return TurnRejected(str(error))
    return None


class TurnKind(Protocol):
    name: str

    def prepare(self, turn: Turn) -> TurnPlan: ...
    def failure(self, error: Exception) -> TurnRejected | None: ...
    def finish(
        self, turn: Turn, plan: TurnPlan, outcome: TurnOutcome, live: Callable[[], bool]
    ) -> TurnOutcome | TurnPlan: ...
    def save(self, tx: Any, turn: Turn, outcome: TurnOutcome) -> None: ...


_kinds: dict[str, TurnKind] = {}


def register_kind(kind: TurnKind) -> None:
    _kinds[kind.name] = kind


def turn_kind(name: str) -> TurnKind:
    return _kinds[name]


def replay(events: Iterable[dict[str, Any]]) -> TurnOutcome:
    text: list[str] = []
    steps: dict[str, dict[str, Any]] = {}
    meta: dict[str, Any] = {}
    for event in events:
        match event["type"]:
            case "text":
                text.append(event["delta"])
            case "reset":
                text.clear()
            case "step":
                step = event["step"]
                steps[step["id"]] = step
                if step["kind"] == "note":
                    text.clear()
            case "meta":
                meta.update((key, value) for key, value in event.items() if key != "type")
    return TurnOutcome("completed", "".join(text), list(steps.values()), meta)
