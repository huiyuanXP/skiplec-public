"""Business hooks and the shared projection of a turn's event stream."""

from collections.abc import Callable, Iterable
from dataclasses import dataclass, field
from typing import Any, Literal, Protocol

from app.agent_sessions.store import Turn
from app.gateway.billing import CallAttribution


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


class TurnRejected(Exception):
    def __init__(self, message: str, *, error_kind: str | None = None, client_error: bool = True):
        super().__init__(message)
        self.message = message
        self.error_kind = error_kind
        self.client_error = client_error


class TurnKind(Protocol):
    name: str

    def prepare(self, turn: Turn) -> TurnPlan: ...
    def failure(self, error: Exception) -> TurnRejected | None: ...
    def finish(self, turn: Turn, plan: TurnPlan, outcome: TurnOutcome, live: Callable[[], bool]) -> TurnOutcome: ...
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
            case "step":
                step = event["step"]
                steps[step["id"]] = step
                if step["kind"] == "note":
                    text.clear()
            case "meta":
                meta.update((key, value) for key, value in event.items() if key != "type")
    return TurnOutcome("completed", "".join(text), list(steps.values()), meta)
