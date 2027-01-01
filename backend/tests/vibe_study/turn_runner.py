"""Shared preparation for Vibe Study server-turn tests: a fake Node session CLI, a scripted gateway model and HTTP helpers."""

from __future__ import annotations

import json
import os
import threading
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any
from uuid import uuid4

from sqlalchemy import text
from sqlmodel import Session

from app.agent_sessions import node_process, runtime, store
from app.core.db import engine
from app.core.db_models import TaskJob
from app.gateway import endpoints as gateway_endpoints
from app.gateway import protocols
from app.shared.path_helper import UniversalFileHandler
from app.shared.user_paths import resolve_user_task_folder
from tests.cheatsheet.conftest import Learner

BASE = "/api/vibe-study"
TURNS = f"{BASE}/turns"
NOTE_FILE = "Memory.md"
NOTE_CONTENT = "# Heading\n\nThe TLB caches translations.\n"
TASK = "task-one"

_SESSION_SCRIPT = r"""
const fs = require('node:fs')
const path = require('node:path')
const readline = require('node:readline')
const RECORD_DIR = __RECORD_DIR__
const EXIT_DIR = __EXIT_DIR__

process.on('SIGTERM', () => {
  try {
    fs.writeFileSync(path.join(EXIT_DIR, String(process.pid)), 'terminated')
  } finally {
    process.exit(0)
  }
})

const lines = readline.createInterface({ input: process.stdin })
lines.once('line', async (line) => {
  const input = JSON.parse(line)
  const record = {
    system: input.system,
    messages: input.messages,
    model: input.model,
    max_turns: input.max_turns,
    budget: input.budget,
    tools: (input.tools || []).map((tool) => tool.name),
    mcp: Boolean(input.mcp && input.mcp.token),
    gateway: Boolean(input.gateway && input.gateway.token),
  }
  fs.writeFileSync(
    path.join(RECORD_DIR, `${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2)}.json`),
    JSON.stringify(record),
  )
  try {
    if (!record.gateway) throw new Error('Missing gateway token')
    if (record.tools.length && !record.mcp) throw new Error('Missing MCP token')
    const body = {
      model: input.model.id,
      messages: [{ role: 'system', content: input.system }, ...input.messages],
      max_tokens: input.model.max_tokens,
      temperature: input.model.temperature,
    }
    if (input.model.effort) body.reasoning_effort = input.model.effort
    const response = await fetch(`${input.gateway.url}/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${input.gateway.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    const payload = await response.json()
    if (!response.ok) {
      const message = (payload && payload.error && payload.error.message) || 'Gateway request failed'
      console.log(JSON.stringify({ event: 'error', kind: 'failed', message }))
      return process.exit(1)
    }
    const choice = (payload.choices || [])[0] || {}
    const content = (choice.message && choice.message.content) || ''
    const stopReason = choice.finish_reason === 'length' ? 'length' : 'stop'
    console.log(JSON.stringify({ event: 'text', delta: content }))
    console.log(JSON.stringify({ event: 'result', stop_reason: stopReason }))
    process.exit(0)
  } catch (error) {
    console.log(JSON.stringify({ event: 'error', kind: 'failed', message: String(error) }))
    process.exit(1)
  }
})
"""


@dataclass
class Reply:
    """One model reply returned through the gateway; `hold` keeps the call open until the test releases it."""

    content: str
    stop_reason: str = "stop"
    hold: bool = False


class ScriptedModel:
    """A gateway upstream model that returns scripted replies and records every call."""

    def __init__(self, release: threading.Event) -> None:
        self._release = release
        self._replies: list[Reply] = []
        self._lock = threading.Lock()
        self.calls: list[dict[str, Any]] = []

    def queue(self, *replies: Reply | str) -> None:
        with self._lock:
            self._replies.extend(Reply(item) if isinstance(item, str) else item for item in replies)

    def complete(self, endpoint: Any, messages: list[dict[str, Any]], **kwargs: Any) -> dict[str, Any]:
        with self._lock:
            self.calls.append(
                {
                    "endpoint": endpoint.provider_id,
                    "model": endpoint.model,
                    "messages": messages,
                    "extra": kwargs.get("extra"),
                    "max_tokens": kwargs.get("max_tokens"),
                }
            )
            reply = self._replies.pop(0) if self._replies else None
        if reply is None:
            raise RuntimeError("The scenario did not queue a model reply")
        if reply.hold and not self._release.wait(15):
            raise RuntimeError("The test did not release the held model call")
        return {
            "id": kwargs.get("call_id") or uuid4().hex,
            "object": "chat.completion",
            "created": int(time.time()),
            "model": endpoint.model,
            "choices": [
                {
                    "index": 0,
                    "message": {"role": "assistant", "content": reply.content},
                    "finish_reason": reply.stop_reason,
                }
            ],
            "usage": {"prompt_tokens": 12, "completion_tokens": 3, "total_tokens": 15},
        }


@dataclass
class TurnRunner:
    """Access to the fake session inputs, exit markers, scripted model and release gate."""

    record_dir: Path
    exit_dir: Path
    model: ScriptedModel
    release: threading.Event = field(default_factory=threading.Event)

    def records(self) -> list[dict[str, Any]]:
        files = sorted(self.record_dir.glob("*.json"))
        return [json.loads(path.read_text()) for path in files]

    def exits(self) -> list[str]:
        return sorted(path.name for path in self.exit_dir.iterdir())

    def wait_records(self, count: int, timeout: float = 8.0) -> list[dict[str, Any]]:
        wait_until(lambda: len(self.records()) >= count, timeout=timeout, message=f"{count} session inputs")
        return self.records()

    def wait_calls(self, count: int, timeout: float = 8.0) -> list[dict[str, Any]]:
        wait_until(lambda: len(self.model.calls) >= count, timeout=timeout, message=f"{count} model calls")
        return self.model.calls


def wait_until(predicate: Callable[[], Any], *, timeout: float = 8.0, message: str = "condition") -> Any:
    deadline = time.monotonic() + timeout
    while True:
        value = predicate()
        if value:
            return value
        if time.monotonic() >= deadline:
            raise AssertionError(f"Timed out waiting for {message}")
        time.sleep(0.02)


def create_note(
    learner: Learner,
    task_id: str = TASK,
    content: str = NOTE_CONTENT,
    file_name: str = NOTE_FILE,
) -> None:
    """Give the learner a finished note with its task row, as the note routes require."""
    with Session(engine) as session:
        if session.get(TaskJob, task_id) is None:
            session.add(
                TaskJob(
                    id=task_id,
                    short_id=task_id,
                    clerk_user_id=learner.clerk_user_id,
                    type="note",
                    status="completed",
                )
            )
            session.commit()
    path = os.path.join(resolve_user_task_folder(learner.username, task_id), file_name)
    assert UniversalFileHandler.write_file(path, content, require_s3_sync=True)


def new_turn_id() -> str:
    return uuid4().hex


def turn_body(
    task_id: str,
    input: dict[str, Any],
    *,
    turn_id: str | None = None,
    model: str = "gpt-4o-mini",
    provider: str | None = None,
    thinking: str | None = None,
    file_name: str = NOTE_FILE,
) -> dict[str, Any]:
    return {
        "turn_id": turn_id or new_turn_id(),
        "scope": {"kind": "html_note", "task_id": task_id, "file_name": file_name},
        "provider": provider,
        "model": model,
        "thinking": thinking,
        "input": input,
    }


def submit(
    client: Any,
    task_id: str,
    input: dict[str, Any],
    **fields: Any,
) -> Any:
    body = fields.pop("body", None) or turn_body(task_id, input, **fields)
    return client.post(f"{BASE}/notes/{task_id}/turns", json=body)


def open_turns(client: Any) -> list[dict[str, Any]]:
    response = client.get(TURNS)
    assert response.status_code == 200, response.text
    return response.json()["turns"]


def wait_for_turn(
    client: Any,
    turn_id: str,
    *,
    status: str | None = None,
    timeout: float = 8.0,
) -> dict[str, Any]:
    def find() -> dict[str, Any] | None:
        for turn in open_turns(client):
            if turn["id"] == turn_id and (status is None or turn["status"] == status):
                return turn
        return None

    return wait_until(find, timeout=timeout, message=f"turn {turn_id} {status or ''}")


def settled_event(client: Any, turn_id: str) -> dict[str, Any]:
    response = client.get(f"/api/agent/turns/{turn_id}/events")
    assert response.status_code == 200, response.text
    events = [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith("data: ")]
    assert events, "The turn stream ended without an event"
    settled = events[-1]
    assert settled.get("type") == "settled", settled
    return settled


def explanation_reply(summary: str, steps: list[tuple[str | None, str]]) -> str:
    parts = [f"<summary>{summary}</summary>"]
    for term, say in steps:
        attribute = f' term="{term}"' if term else ""
        parts.append(f"<step{attribute}>{say}</step>")
    return "".join(parts)


def steps_reply(summary: str, count: int, *, prefix: str = "Step") -> str:
    return explanation_reply(summary, [(f"{prefix}{index}", f"{prefix} {index} says this.") for index in range(1, count + 1)])


def branch_reply(answer: str) -> str:
    return f"<answer>{answer}</answer>"


def usage_rows(learner: Learner) -> list[tuple[str, str, str | None, str]]:
    with engine.connect() as connection:
        rows = connection.execute(
            text(
                "SELECT purpose, plugin, task_id, status FROM usage_events "
                "WHERE clerk_user_id = :user ORDER BY created_at, call_id"
            ),
            {"user": learner.clerk_user_id},
        )
        return [(str(row[0]), str(row[1]), row[2], str(row[3])) for row in rows]


def write_session_script(tmp_path: Path) -> Path:
    record_dir = tmp_path / "records"
    exit_dir = tmp_path / "exits"
    record_dir.mkdir()
    exit_dir.mkdir()
    script = tmp_path / "session.cjs"
    script.write_text(
        _SESSION_SCRIPT.replace("__RECORD_DIR__", json.dumps(str(record_dir))).replace(
            "__EXIT_DIR__", json.dumps(str(exit_dir))
        )
    )
    return script


@contextmanager
def serve_turns(
    configured_platform_provider: Any,
    monkeypatch: Any,
    tmp_path: Path,
) -> Iterator[TurnRunner]:
    """Run the real runtime and gateway against the fake session CLI and scripted model."""
    _ = configured_platform_provider
    script = write_session_script(tmp_path)
    record_dir = tmp_path / "records"
    exit_dir = tmp_path / "exits"
    monkeypatch.setattr(node_process, "CLI", script)
    monkeypatch.setattr(runtime, "_drain_deadline", float("inf"))
    monkeypatch.setattr(runtime, "HEARTBEAT_SECONDS", 0.2)
    monkeypatch.setattr(runtime, "TURN_SECONDS", 8)
    monkeypatch.setattr(runtime, "RETRY_SECONDS", 4)
    monkeypatch.setattr(gateway_endpoints, "validate_provider_base_url", lambda base_url, **_: None)
    release = threading.Event()
    runner = TurnRunner(record_dir, exit_dir, ScriptedModel(release), release)
    monkeypatch.setattr(protocols, "openai_chat_complete", runner.model.complete)
    earlier = set(threading.enumerate())

    def working() -> list[threading.Thread]:
        names = ("(process_request_thread)", "agent-produce", "agent-finish")
        return [
            thread for thread in threading.enumerate() if thread not in earlier and thread.name.endswith(names)
        ]

    try:
        yield runner
    finally:
        runner.release.set()
        runtime._shutdown()
        assert not runtime._owned
        # A stopped turn's model call still records its usage, which must land before the learner's rows are removed.
        wait_until(lambda: not working(), timeout=30, message="background model calls to end")
        with store.transaction() as tx:
            tx.execute("DELETE FROM agent_turns", {})
