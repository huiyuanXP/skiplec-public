"""Run one pi Agent through the Node CLI in `agents/runtime/node/cli.ts`."""

import json
import os
import subprocess
import threading
from collections.abc import Callable
from contextlib import suppress
from pathlib import Path
from typing import Any

from app.llm.base_service import reasoning_effort_for
from app.shared.logger import get_logger

logger = get_logger(__name__)

AGENTS_CLI_PATH = Path(
    os.environ.get("AGENTS_CLI_PATH") or Path(__file__).resolve().parents[3] / "agents" / "runtime" / "node" / "cli.ts"
)


class AgentBridgeError(RuntimeError):
    """The Node agent run failed or returned unreadable output.

    ``output`` holds the CLI's partial ``final_text``/``steps``/``usage`` when the run itself failed.
    """

    def __init__(self, message: str, output: dict[str, Any] | None = None):
        super().__init__(message)
        self.output = output or {}


RENDER_CHECK_CLI_PATH = AGENTS_CLI_PATH.parent / "renderCheckCli.ts"
VIBE_STUDY_CLI_PATH = AGENTS_CLI_PATH.parents[2] / "vibeStudy" / "cli.ts"

# Runtime-only variables a Node child needs; credentials and application settings stay in the parent process.
_SAFE_CHILD_ENV_KEYS = frozenset(
    {
        "PATH",
        "HOME",
        "USER",
        "LOGNAME",
        "SHELL",
        "LANG",
        "LC_ALL",
        "LC_CTYPE",
        "TMPDIR",
        "TMP",
        "TEMP",
        "TZ",
        "NODE_ENV",
        "NODE_OPTIONS",
        "NODE_PATH",
        "NODE_EXTRA_CA_CERTS",
        "SSL_CERT_FILE",
        "SSL_CERT_DIR",
        "LD_LIBRARY_PATH",
        "DYLD_LIBRARY_PATH",
        "SystemRoot",
        "ComSpec",
        "PATHEXT",
        "OS",
    }
)


def _child_env(overrides: dict[str, str] | None) -> dict[str, str]:
    """Build the subprocess environment from runtime variables plus explicit gateway values."""
    environment = {key: os.environ[key] for key in _SAFE_CHILD_ENV_KEYS if key in os.environ}
    if overrides:
        for key in ("GATEWAY_API_KEY", "GATEWAY_BASE_URL"):
            if key in overrides:
                environment[key] = overrides[key]
    return environment


def _agent_input(payload: dict[str, Any]) -> dict[str, Any]:
    """The CLI input with the thinking level ``payload["model"]`` accepts (``reasoning_effort_for``; else "off")."""
    if "model" not in payload:
        return payload
    return {**payload, "effort": reasoning_effort_for(payload["model"], payload.get("effort")) or "off"}


def run_agent_stream(
    payload: dict[str, Any],
    on_event: Callable[[dict[str, Any]], None],
    *,
    timeout: float = 600,
    node_bin: str | None = None,
    env: dict[str, str] | None = None,
    cancel_event: threading.Event | None = None,
) -> dict[str, Any]:
    """Run the Node agent in stream mode: call ``on_event`` for each NDJSON event line, return the result dict.

    The child gets runtime variables from an allowlist plus ``env``, which supplies this run's
    gateway token and loopback base URL (``GATEWAY_API_KEY``, ``GATEWAY_BASE_URL``), so pi-ai reaches
    the gateway without holding upstream Endpoint credentials. The CLI receives ``payload`` plus
    ``"stream": true`` and writes ``{"event": "draft", "text"}`` lines (the in-progress
    ``check_length`` draft) before one ``{"result": {...}}`` line. Errors, timeouts, cancellation and
    unreadable output raise ``AgentBridgeError``. ``on_event`` runs on the calling thread while the
    child is still running.
    """
    if cancel_event is not None and cancel_event.is_set():
        raise AgentBridgeError("Agent run was cancelled")
    node = node_bin or os.environ.get("AGENTS_NODE_BIN", "node")
    try:
        process = subprocess.Popen(
            [node, str(AGENTS_CLI_PATH)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            env=_child_env(env),
        )
    except OSError as error:
        raise AgentBridgeError(f"Agent CLI could not finish: {error}") from error

    timed_out = threading.Event()
    cancelled = threading.Event()
    stop_watch = threading.Event()

    def _kill() -> None:
        timed_out.set()
        process.kill()

    def _watch_cancel() -> None:
        assert cancel_event is not None
        while not stop_watch.is_set():
            if cancel_event.wait(0.05):
                cancelled.set()
                with suppress(ProcessLookupError):
                    process.kill()
                return

    stdin, stdout, stderr = process.stdin, process.stdout, process.stderr
    assert stdin is not None and stdout is not None and stderr is not None  # all three are PIPE
    stderr_tail: list[str] = []
    stderr_reader = threading.Thread(target=lambda: stderr_tail.append(stderr.read()), daemon=True)
    stderr_reader.start()
    watcher = threading.Thread(target=_watch_cancel, daemon=True) if cancel_event is not None else None
    if watcher is not None:
        watcher.start()
    timer = threading.Timer(timeout, _kill)
    timer.start()
    last: Any = None
    try:
        try:
            stdin.write(json.dumps({**_agent_input(payload), "stream": True}))
            stdin.close()
        except BrokenPipeError:
            pass  # the child exited early; its output says why
        for line in stdout:
            if not line.strip():
                continue
            try:
                message = json.loads(line)
            except json.JSONDecodeError:
                last = None
                continue
            if isinstance(message, dict) and "event" in message:
                on_event(message)
            else:
                last = message
        returncode = process.wait()
    except BaseException:
        process.kill()
        process.wait()
        raise
    finally:
        timer.cancel()
        stop_watch.set()
        if watcher is not None:
            watcher.join(timeout=1)
        stderr_reader.join(timeout=5)

    # A run that finished just before the kill is already paid for, so its result stands.
    finished = returncode == 0 and isinstance(last, dict) and isinstance(last.get("result"), dict)
    if cancelled.is_set() and not finished:
        raise AgentBridgeError("Agent run was cancelled", last if isinstance(last, dict) else {})
    if timed_out.is_set():
        raise AgentBridgeError(f"Agent CLI could not finish: timed out after {timeout} seconds")
    if not isinstance(last, dict):
        logger.error("agent_cli_bad_output", extra={"returncode": returncode, "stderr": "".join(stderr_tail)[-2000:]})
        raise AgentBridgeError(f"Agent CLI returned non-JSON output (exit {returncode})")
    if returncode != 0 or "error" in last:
        raise AgentBridgeError(last.get("error") or f"Agent CLI exited with {returncode}", last)
    result = last.get("result")
    if not isinstance(result, dict):
        raise AgentBridgeError("Agent CLI stream ended without a result object")
    return result


def run_render_check(payload: dict[str, Any], *, timeout: float = 120, node_bin: str | None = None) -> dict[str, Any]:
    """Run KaTeX/markdown render checks without a model call.

    `{"markdown"}` -> `{blocks, issues}`, `{"blocks": [{id, text}]}` -> `{issues}`,
    `{"formulas": [{latex, display}]}` -> `{formulas: [{ok, error, mathml}]}`.
    """
    return _run_node_cli(RENDER_CHECK_CLI_PATH, payload, timeout=timeout, node_bin=node_bin)


def run_vibe_study(payload: dict[str, Any], *, timeout: float = 120, node_bin: str | None = None) -> dict[str, Any]:
    """Build a Vibe Study prompt or parse the model's reply."""
    return _run_node_cli(VIBE_STUDY_CLI_PATH, payload, timeout=timeout, node_bin=node_bin)


def _run_node_cli(
    cli_path: Path,
    payload: dict[str, Any],
    *,
    timeout: float,
    node_bin: str | None,
    env: dict[str, str] | None = None,
) -> dict[str, Any]:
    node = node_bin or os.environ.get("AGENTS_NODE_BIN", "node")
    try:
        completed = subprocess.run(
            [node, str(cli_path)],
            input=json.dumps(payload),
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
            env=_child_env(env),
        )
    except (OSError, subprocess.TimeoutExpired) as error:
        raise AgentBridgeError(f"Agent CLI could not finish: {error}") from error

    try:
        result = json.loads(completed.stdout)
    except json.JSONDecodeError as error:
        logger.error(
            "agent_cli_bad_output", extra={"returncode": completed.returncode, "stderr": completed.stderr[-2000:]}
        )
        raise AgentBridgeError(f"Agent CLI returned non-JSON output (exit {completed.returncode})") from error
    if not isinstance(result, dict):
        raise AgentBridgeError("Agent CLI returned JSON that is not an object")
    if completed.returncode != 0 or "error" in result:
        raise AgentBridgeError(result.get("error") or f"Agent CLI exited with {completed.returncode}", result)
    return result
