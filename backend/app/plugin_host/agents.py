"""Plugin turns on the shared Agent runtime."""

import asyncio
from collections.abc import Callable
from dataclasses import replace
from typing import Any

from app.agent_sessions import runtime, store
from app.agent_sessions.kinds import TurnOutcome, TurnPlan, TurnRejected, TurnTool, register_kind
from app.auth.dependencies import current_user_for_id
from app.gateway.billing import CallAttribution, require_non_negative_balance
from app.gateway.capabilities import model_accepts_images
from app.kernel import operations as ops
from app.kernel import plugin_registry
from app.llm.purpose_registry import get_purpose
from app.shared.logger import get_logger

logger = get_logger(__name__)


def _tool(operation: str, workspaces: frozenset[str]) -> TurnTool:
    op = ops._registry.get(operation)
    if op is None:
        raise TurnRejected(f"Tool unavailable: {operation}")
    bound = {}
    if len(workspaces) == 1 and "workspace" in op.input.model_json_schema().get("properties", {}):
        bound["workspace"] = next(iter(workspaces))
    name = operation.replace(".", "_").replace("-", "_")
    return TurnTool(name=name, label=operation, operation=operation, bound=bound)


class PluginTurnKind:
    name = "plugin"

    def prepare(self, turn: store.Turn) -> TurnPlan:
        request = turn.request
        plugin_id = request["plugin_id"]
        if not plugin_registry.enabled(turn.clerk_user_id, plugin_id):
            raise TurnRejected("Plugin is disabled", error_kind="plugin_disabled")
        purpose = get_purpose(request["purpose"])
        if purpose is None or purpose.plugin != plugin_id:
            raise TurnRejected("Plugin purpose unavailable")
        require_non_negative_balance(turn.clerk_user_id)
        workspaces = frozenset(request["workspaces"])
        effort = purpose.reasoning_effort
        # The Node session protocol carries all system instructions in one field.
        system = request.get("system")
        instructions = [purpose.system_prompt if system is None else system]
        messages = []
        for message in request["messages"]:
            if message["role"] == "system":
                instructions.append(message["content"])
            else:
                messages.append(message)
        return TurnPlan(
            system="\n\n".join(part for part in instructions if part),
            messages=messages,
            endpoint_id=request["provider"],
            model=request["model"],
            accepts_images=model_accepts_images(request["model"]),
            max_tokens=32768 if effort in {"high", "xhigh", "max"} else 16384,
            temperature=0.7,
            max_turns=8,
            max_tool_result_chars=20000,
            max_context_chars=360000,
            attribution=CallAttribution(purpose.purpose_id, plugin=plugin_id),
            effort=effort,
            tools=[_tool(name, workspaces) for name in purpose.tools],
            workspaces=workspaces,
            scopes=frozenset(request["scopes"]),
            write_tier=request["write_tier"],
        )

    def failure(self, error: Exception) -> TurnRejected | None:
        from app.chat.turns import ChatTurnKind

        return ChatTurnKind().failure(error)

    def finish(self, turn: store.Turn, plan: TurnPlan, outcome: TurnOutcome, live: Callable[[], bool]) -> TurnOutcome:
        if outcome.status != "completed" or not live():
            return outcome
        plugin_id = turn.request["plugin_id"]
        purpose = get_purpose(turn.request["purpose"])
        if purpose is None or purpose.plugin != plugin_id:
            return replace(outcome, status="failed", error="Plugin purpose unavailable. The result was not saved.")
        if not purpose.on_finish:
            return outcome
        try:
            from app.plugin_host import host

            user = current_user_for_id(turn.clerk_user_id)
            if user is None:
                raise TurnRejected("Account unavailable")
            caller = ops.OperationCaller(
                user=user,
                plugin_id=plugin_id,
                scopes=plan.scopes or frozenset(),
                # The model's tier limits its tools. The plugin saves with the tier of whoever started the turn.
                write_tier=turn.request["finish_write_tier"],
                workspaces=plan.workspaces,
            )
            host.invoke(
                plugin_id,
                purpose.on_finish,
                {
                    "turn_id": turn.id,
                    "session_id": turn.session_id,
                    "content": outcome.content,
                    "context": turn.request["context"],
                    "output_truncated": outcome.output_truncated,
                },
                caller,
                read_only=False,
                timeout=60,
                should_stop=lambda: not live(),
            )
        except (Exception, asyncio.CancelledError) as exc:
            logger.error(
                "Plugin result save failed: plugin=%s turn=%s error=%s", plugin_id, turn.id, type(exc).__name__
            )
            return replace(outcome, status="failed", error="The plugin could not save the result.")
        return outcome

    def save(self, tx: Any, turn: store.Turn, outcome: TurnOutcome) -> None:
        pass


def stop_plugin_turns(user_id: str, plugin_id: str) -> None:
    for turn_id in store.active_plugin_turn_ids(user_id, plugin_id):
        runtime.stop_turn(turn_id, user_id)


register_kind(PluginTurnKind())
