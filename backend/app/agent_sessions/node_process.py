"""One stdin request per Node child, with a single expiring warm spare."""

import json
import os
import subprocess
import threading
from collections.abc import Iterator
from contextlib import suppress
from dataclasses import asdict
from typing import Any

from app.agent_sessions.kinds import TurnPlan
from app.core.config import settings
from app.kernel import operations as ops
from app.shared.agents_bridge import AGENTS_CLI_PATH, _child_env
from app.shared.logger import get_logger

logger = get_logger(__name__)
CLI = AGENTS_CLI_PATH.with_name("sessionCli.ts")
IDLE_SECONDS = 600.0


def plan_tools(plan: TurnPlan) -> list[dict[str, Any]]:
    tools = []
    for tool in plan.tools:
        op = ops._registry[tool.operation]
        tools.append({**asdict(tool), "description": op.description, "input_schema": op.input.model_json_schema()})
    return tools


def session_input(plan: TurnPlan, gateway: dict[str, str], token: str | None) -> dict[str, Any]:
    tools = plan_tools(plan)
    model: dict[str, Any] = {
        "id": plan.model,
        "accepts_images": plan.accepts_images,
        "max_tokens": plan.max_tokens,
        "temperature": plan.temperature,
    }
    if plan.effort:
        model["effort"] = plan.effort
    payload: dict[str, Any] = {
        "system": plan.system,
        "messages": plan.messages,
        "model": model,
        "gateway": {"url": gateway["GATEWAY_BASE_URL"], "token": gateway["GATEWAY_API_KEY"]},
        "tools": tools,
        "max_turns": plan.max_turns,
        "budget": {
            "max_tool_result_chars": plan.max_tool_result_chars,
            "max_context_chars": plan.max_context_chars,
        },
    }
    if token:
        payload["mcp"] = {"url": settings.AGENT_MCP_URL, "token": token}
    return payload


class Node:
    def __init__(self) -> None:
        self.process = subprocess.Popen(
            [os.environ.get("AGENTS_NODE_BIN", "node"), str(CLI)],
            env=_child_env(None),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        self._tail = b""
        self._reader = threading.Thread(target=self._stderr, name="agent-stderr", daemon=True)
        self._reader.start()

    def _stderr(self) -> None:
        stream = self.process.stderr
        assert stream is not None
        while chunk := stream.read(4096):
            self._tail = (self._tail + chunk)[-4096:]

    def events(self, payload: dict[str, Any]) -> Iterator[dict[str, Any]]:
        child = self.process
        assert child.stdin and child.stdout
        child.stdin.write(json.dumps(payload, ensure_ascii=False).encode() + b"\n")
        child.stdin.flush()
        terminal = None
        for line in child.stdout:
            event = json.loads(line)
            if event["event"] in ("result", "error"):
                terminal = event
            else:
                yield event
        code = child.wait()
        if terminal is None or (terminal["event"] == "result" and code):
            raise RuntimeError("Agent child exited before completing the protocol")
        yield terminal

    def terminate(self) -> None:
        child = self.process
        if child.poll() is None:
            child.terminate()
            try:
                child.wait(timeout=1)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()

    def close(self) -> None:
        self.terminate()
        self._reader.join()
        if self.process.returncode and self.process.returncode != -15:
            # stderr can contain provider frames. Only classify known runtime diagnostics.
            diagnostic = next(
                (code for code in ("ERR_MODULE_NOT_FOUND", "SyntaxError", "TypeError") if code.encode() in self._tail),
                "other",
            )
            logger.warning(
                "Agent child exited",
                extra={"fields": {"exit_code": self.process.returncode, "diagnostic": diagnostic}},
            )
        for stream in (self.process.stdin, self.process.stdout, self.process.stderr):
            if stream:
                with suppress(BrokenPipeError):
                    stream.close()


_lock = threading.Lock()
_spare: tuple[Node, threading.Timer] | None = None


def close_idle(expected: Node | None = None) -> None:
    global _spare
    with _lock:
        if _spare is None or (expected is not None and expected is not _spare[0]):
            return
        node, timer = _spare
        _spare = None
        timer.cancel()
    node.close()


def prewarm() -> None:
    global _spare
    with _lock:
        if _spare:
            node, previous = _spare
            previous.cancel()
            if node.process.poll() is not None:
                node.close()
                _spare = None
        if _spare is None:
            node = Node()
        timer = threading.Timer(IDLE_SECONDS, close_idle, (node,))
        timer.daemon = True
        _spare = node, timer
        timer.start()


def acquire() -> Node:
    global _spare
    with _lock:
        if _spare:
            node, timer = _spare
            _spare = None
            timer.cancel()
            if node.process.poll() is None:
                return node
            node.close()
    return Node()
