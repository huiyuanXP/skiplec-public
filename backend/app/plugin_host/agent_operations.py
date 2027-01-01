"""Start, follow and cancel plugin Agent turns."""

import json
from typing import Any, Self
from uuid import uuid4

from pydantic import BaseModel, Field, model_validator

from app.agent_sessions import runtime, store
from app.auth.access_tokens import valid_session_workspaces
from app.gateway.billing import require_non_negative_balance
from app.gateway.capabilities import Capability
from app.kernel import operations as ops
from app.kernel import plugin_registry
from app.learning.model_call import purpose_model
from app.llm.endpoint_config_service import resolve_endpoint_for_dispatch
from app.llm.model_source import agent_provider_id
from app.llm.purpose_registry import PurposeDefinition
from app.persistence.access_tokens import WriteTier
from app.plugin_host.agents import PluginTurnKind
from app.plugin_host.model_operations import ModelRequest, plugin_purpose

_TIERS = ("read", "propose", "auto")


class StartAgent(ModelRequest):
    system: str | None = None
    workspaces: list[str] = Field(default_factory=list, max_length=200)
    write_tier: WriteTier = "read"
    session_id: str | None = Field(default=None, min_length=1, max_length=64, pattern=r"^[^:\x00]+$")
    context: dict[str, Any] = Field(default_factory=dict)

    @model_validator(mode="after")
    def check_turn(self) -> Self:
        if self.messages[-1].role != "user":
            raise ValueError("The last message must be from the user")
        if len(json.dumps(self.context, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()) > 16384:
            raise ValueError("Agent context exceeds 16 KiB")
        return self


class TurnRequest(ops.OperationInput):
    turn_id: str = Field(min_length=1, max_length=64)


class GetAgent(TurnRequest):
    after: int = Field(default=0, ge=0)


class AgentTurn(BaseModel):
    turn_id: str
    session_id: str
    status: store.Status


class AgentResult(BaseModel):
    status: store.Status
    content: str
    output_truncated: bool = False
    error: str | None
    error_kind: str | None
    events: list[dict[str, Any]]
    next: int


def _resolve_start(request: StartAgent, caller: ops.OperationCaller) -> PurposeDefinition:
    if caller.workspaces is not None and not caller.workspaces.issuperset(request.workspaces):
        raise ops.OperationError("forbidden", 403, "Operation outside the token workspace")
    purpose = plugin_purpose(request, caller)
    if not valid_session_workspaces(caller.user, request.workspaces, plugin=True):
        raise ops.OperationError("forbidden", 403, "Invalid agent workspace")
    if _TIERS.index(request.write_tier) > _TIERS.index(caller.write_tier):
        raise ops.OperationError("forbidden", 403, "Agent write tier exceeds the caller's permissions")
    return purpose


@ops.operation(
    "agent.start",
    description="Start one Agent turn under a plugin purpose.",
    input=StartAgent,
    output=AgentTurn,
    scope="agents:run",
    side_effect="write",
    idempotent=False,
    undo="none",
    mode="sync",
    plugin_only=True,
    resolve=_resolve_start,
)
def start_agent(request: StartAgent, call: ops.OperationCall) -> AgentTurn:
    if runtime.draining():
        raise ops.OperationError("unavailable", 503, "Server is shutting down")
    user = call.caller.user
    require_non_negative_balance(user.clerk_user_id)
    choice = purpose_model(user, request.purpose, request.model, request.provider)
    if agent_provider_id(choice.provider_id) is not None:
        resolve_endpoint_for_dispatch(user.clerk_user_id, choice.provider_id, choice.model, needs=Capability.TOOLS)
    scopes = call.caller.scopes
    if "*" in scopes:
        info = plugin_registry.get_plugin(call.target.plugin)
        if info is None:
            raise ops.OperationError("unavailable", 503, "Plugin unavailable")
        scopes = info.permissions
    payload = request.model_dump(exclude={"session_id"})
    payload.update(
        plugin_id=call.target.plugin,
        scopes=sorted(scopes),
        finish_write_tier=call.caller.write_tier,
        model=choice.model,
        provider=choice.provider_id,
    )
    try:
        turn, _ = store.start(
            turn_id=uuid4().hex,
            session_id=request.session_id or uuid4().hex,
            conversation_id=None,
            clerk_user_id=user.clerk_user_id,
            kind=PluginTurnKind.name,
            provider="pi",
            request=payload,
            owner=runtime.owner_id() if runtime.serving() else None,
        )
    except (store.SessionBusyError, PermissionError) as exc:
        raise ops.conflict("Session already has an active turn") from exc
    if turn.owner is not None:
        runtime.dispatch_turn(turn)
    return AgentTurn(turn_id=turn.id, session_id=turn.session_id, status=turn.status)


def _visible_turn(request: TurnRequest, caller: ops.OperationCaller) -> store.Turn:
    turn = store.get(request.turn_id, caller.user.clerk_user_id)
    if turn is None or turn.kind != PluginTurnKind.name:
        raise ops.not_found("Turn not found")
    if caller.plugin_id and turn.request["plugin_id"] != caller.plugin_id:
        raise ops.not_found("Turn not found")
    return turn


@ops.workspace_locator("turn_id")
def _turn_workspace(turn_id: str, caller: ops.OperationCaller) -> object:
    turn = _visible_turn(TurnRequest(turn_id=turn_id), caller)
    if caller.plugin_id:
        return ops.PLUGIN_OWNED
    workspaces = turn.request["workspaces"]
    if caller.workspaces is not None and not caller.workspaces.issuperset(workspaces):
        return None
    return workspaces[0] if workspaces else None


@ops.operation(
    "agent.get",
    description="Read a plugin turn and the next page of events after a sequence number.",
    input=GetAgent,
    output=AgentResult,
    scope="agents:read",
    side_effect="read",
    idempotent=True,
    undo="none",
    mode="sync",
    resolve=_visible_turn,
)
def get_agent(request: GetAgent, call: ops.OperationCall) -> AgentResult:
    turn: store.Turn = call.target
    result = turn.result or {}
    page = store.read_events(turn.id, request.after)
    return AgentResult(
        status=turn.status,
        content=result.get("content", ""),
        output_truncated=result.get("output_truncated", False),
        error=result.get("error"),
        error_kind=result.get("error_kind"),
        events=[{"seq": seq, "event": event} for seq, event in page],
        next=page[-1][0] if page else request.after,
    )


@ops.operation(
    "agent.cancel",
    description="Stop a plugin turn and retain its partial response.",
    input=TurnRequest,
    output=AgentTurn,
    scope="agents:run",
    side_effect="write",
    idempotent=True,
    undo="none",
    mode="sync",
    resolve=_visible_turn,
)
def cancel_agent(request: TurnRequest, call: ops.OperationCall) -> AgentTurn:
    turn = runtime.stop_turn(request.turn_id, call.caller.user.clerk_user_id)
    if turn is None:
        raise ops.not_found("Turn not found")
    return AgentTurn(turn_id=turn.id, session_id=turn.session_id, status=turn.status)
