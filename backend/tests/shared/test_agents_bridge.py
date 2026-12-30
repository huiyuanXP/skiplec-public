import os
import shutil
import threading
import time

import pytest

from app.shared.agents_bridge import AGENTS_CLI_PATH, AgentBridgeError, run_agent_stream

pytestmark = pytest.mark.skipif(
    shutil.which("node") is None or not AGENTS_CLI_PATH.exists(),
    reason="Node agent CLI is not available in this runtime",
)


def test_cli_errors_surface_as_bridge_errors():
    payload = {
        "system": "test",
        "messages": [{"role": "assistant", "content": "hi"}],
        "model": "test-model",
    }

    with pytest.raises(AgentBridgeError, match="The last message must be a user message"):
        run_agent_stream(payload, lambda _event: None, timeout=30)


def _fake_cli(tmp_path, body: str):
    script = tmp_path / "fake_cli.mjs"
    script.write_text(body, encoding="utf-8")
    return script


def test_stream_relays_draft_events_and_returns_the_result(tmp_path, monkeypatch):
    from app.shared import agents_bridge

    script = _fake_cli(
        tmp_path,
        """
let raw = ''
for await (const c of process.stdin) raw += c
const input = JSON.parse(raw)
process.stdout.write(JSON.stringify({ event: 'draft', text: '## A' }) + '\\n')
process.stdout.write(JSON.stringify({ event: 'draft', text: '## AB' }) + '\\n')
process.stdout.write(JSON.stringify({ result: { final_text: 'DONE', stream: input.stream } }) + '\\n')
""",
    )
    monkeypatch.setattr(agents_bridge, "AGENTS_CLI_PATH", script)
    events: list[dict] = []
    result = agents_bridge.run_agent_stream({"x": 1}, events.append, timeout=30)
    assert events == [{"event": "draft", "text": "## A"}, {"event": "draft", "text": "## AB"}]
    assert result == {"final_text": "DONE", "stream": True}


def test_stream_errors_keep_the_partial_output(tmp_path, monkeypatch):
    from app.shared import agents_bridge

    script = _fake_cli(
        tmp_path,
        """
process.stdout.write(JSON.stringify({ event: 'draft', text: '## A' }) + '\\n')
process.stdout.write(JSON.stringify({ error: 'turn limit', usage: { output_tokens: 5 } }) + '\\n')
process.exitCode = 1
""",
    )
    monkeypatch.setattr(agents_bridge, "AGENTS_CLI_PATH", script)
    events: list[dict] = []
    with pytest.raises(AgentBridgeError, match="turn limit") as caught:
        agents_bridge.run_agent_stream({}, events.append, timeout=30)
    assert caught.value.output["usage"] == {"output_tokens": 5}
    assert events == [{"event": "draft", "text": "## A"}]


def test_stream_timeout_is_a_bridge_error(tmp_path, monkeypatch):
    from app.shared import agents_bridge

    script = _fake_cli(tmp_path, "setTimeout(() => {}, 10000)\n")
    monkeypatch.setattr(agents_bridge, "AGENTS_CLI_PATH", script)
    with pytest.raises(AgentBridgeError, match="could not finish"):
        agents_bridge.run_agent_stream({}, lambda e: None, timeout=0.1)


def test_children_receive_gateway_values_without_parent_credentials(tmp_path, monkeypatch):
    from app.shared import agents_bridge

    script = _fake_cli(
        tmp_path,
        """
let raw = ''
for await (const c of process.stdin) raw += c
const env = Object.fromEntries(Object.entries(process.env))
process.stdout.write(JSON.stringify({ result: { env } }) + '\\n')
""",
    )
    monkeypatch.setattr(agents_bridge, "AGENTS_CLI_PATH", script)
    for key, value in {
        "NEWAPI_API_KEY": "upstream-newapi-key",
        "NEWAPI_BASE_URL": "https://upstream.example/v1",
        "EXAMPLE_API_KEY": "upstream-example-key",
        "MISTRAL_API_KEY": "upstream-mistral-key",
        "MINERU_API_TOKEN": "upstream-mineru-token",
        "AWS_SECRET_ACCESS_KEY": "upstream-aws-secret",
        "DATABASE_URL": "postgresql://user:secret@db/app",
    }.items():
        monkeypatch.setenv(key, value)
    gateway_env = {
        "GATEWAY_API_KEY": "gw_test_token",
        "GATEWAY_BASE_URL": "http://127.0.0.1:4567/v1",
        "EXAMPLE_API_KEY": "upstream-override",
    }

    env = agents_bridge.run_agent_stream({"x": 1}, lambda _event: None, timeout=30, env=gateway_env)["env"]

    assert env["GATEWAY_API_KEY"] == "gw_test_token"
    assert env["GATEWAY_BASE_URL"] == "http://127.0.0.1:4567/v1"
    assert "PATH" in env
    for key in (
        "NEWAPI_API_KEY",
        "NEWAPI_BASE_URL",
        "EXAMPLE_API_KEY",
        "MISTRAL_API_KEY",
        "MINERU_API_TOKEN",
        "AWS_SECRET_ACCESS_KEY",
        "DATABASE_URL",
    ):
        assert key not in env


@pytest.mark.parametrize(("model", "expected"), [("claude-opus-5-5", "medium"), ("x-test-2", "off")])
def test_agent_runs_send_reasoning_effort_only_for_claude_models(tmp_path, monkeypatch, model, expected):
    from app.shared import agents_bridge

    script = _fake_cli(
        tmp_path,
        """
let raw = ''
for await (const c of process.stdin) raw += c
const input = JSON.parse(raw)
const result = { final_text: 'DONE', effort: input.effort }
process.stdout.write(JSON.stringify({ result }) + '\\n')
""",
    )
    monkeypatch.setattr(agents_bridge, "AGENTS_CLI_PATH", script)
    payload = {"model": model, "effort": "medium"}

    assert agents_bridge.run_agent_stream(payload, lambda _: None, timeout=30)["effort"] == expected


def test_stream_cancellation_kills_the_child_and_reports_cancellation(tmp_path, monkeypatch):
    from app.shared import agents_bridge

    pid_path = tmp_path / "child.pid"
    script = _fake_cli(
        tmp_path,
        f"""
import fs from 'node:fs';
fs.writeFileSync({str(pid_path)!r}, String(process.pid));
process.stdout.write(JSON.stringify({{ event: 'draft', text: '## A' }}) + '\\n');
setTimeout(() => {{}}, 10000);
""",
    )
    monkeypatch.setattr(agents_bridge, "AGENTS_CLI_PATH", script)
    cancel = threading.Event()
    cancelled_at = {}

    def on_event(event):
        cancelled_at["at"] = time.monotonic()
        cancel.set()

    with pytest.raises(AgentBridgeError, match="Agent run was cancelled") as caught:
        agents_bridge.run_agent_stream({}, on_event, timeout=30, cancel_event=cancel)
    assert caught.value.output == {}
    assert time.monotonic() - cancelled_at["at"] < 0.5
    child_pid = int(pid_path.read_text())
    with pytest.raises(ProcessLookupError):
        os.kill(child_pid, 0)


def test_stream_cancellation_before_start_never_spawns_a_child(tmp_path, monkeypatch):
    from app.shared import agents_bridge

    script = _fake_cli(tmp_path, "process.stdout.write('{}')\n")
    monkeypatch.setattr(agents_bridge, "AGENTS_CLI_PATH", script)
    cancel = threading.Event()
    cancel.set()
    with pytest.raises(AgentBridgeError, match="Agent run was cancelled"):
        agents_bridge.run_agent_stream({}, lambda _: None, timeout=30, cancel_event=cancel)


def test_stream_returns_a_result_that_finished_before_the_cancellation(tmp_path, monkeypatch):
    from app.shared import agents_bridge

    script = _fake_cli(
        tmp_path,
        """
process.stdout.write(JSON.stringify({ event: 'draft', text: '## A' }) + '\\n');
process.stdout.write(JSON.stringify({ result: { final_text: '## A' } }) + '\\n');
""",
    )
    monkeypatch.setattr(agents_bridge, "AGENTS_CLI_PATH", script)
    cancel = threading.Event()

    def on_event(event):
        time.sleep(1)  # the child exits while its first line is still being handled
        cancel.set()
        time.sleep(0.2)

    assert agents_bridge.run_agent_stream({}, on_event, timeout=30, cancel_event=cancel) == {"final_text": "## A"}
