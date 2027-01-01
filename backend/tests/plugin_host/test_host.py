"""Plugin host startup, activation failures, calls, offline recovery and timeouts."""

from __future__ import annotations

import importlib
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient

from app.auth.access_tokens import create_personal_token
from app.auth.dependencies import current_user_for_id
from app.core.config import settings
from app.kernel import operations as ops
from app.kernel import plugin_document_operations, plugin_registry, recipes, validation
from app.kernel.operations import OperationCaller, OperationError, describe_operations
from app.llm import purpose_registry as purposes
from app.main import app
from app.notes.trash_store import _transaction
from app.persistence import plugin_state
from app.plugin_host import host
from app.plugin_host.tokens import KernelTransport
from tests.conftest import UNIFIED_TEST_USER_CLERK_ID

SAMPLE_DIR = Path(__file__).resolve().parent / "plugins"
MakePlugin = Callable[..., Path]


@pytest.fixture(autouse=True)
def clean_plugin_tables() -> Iterator[None]:
    yield
    with _transaction(independent=True) as tx:
        tx.execute("DELETE FROM plugin_settings", {})
        tx.execute("DELETE FROM plugin_events", {})


def _registries() -> dict[str, Any]:
    return {
        "operations": describe_operations(),
        "purposes": purposes.list_purposes(),
        "recipes": dict(recipes._recipes),
        "goals": dict(recipes._goals),
        "validators": dict(validation._registry),
        "documents": dict(plugin_document_operations._document_types),
    }


def _session_user() -> Any:
    user = current_user_for_id(UNIFIED_TEST_USER_CLERK_ID)
    assert user is not None
    return user


def _mcp_tools(client: TestClient, token: str) -> set[str]:
    response = client.post(
        "/api/mcp",
        headers={
            "Accept": "application/json, text/event-stream",
            "Authorization": f"Bearer {token}",
            "MCP-Protocol-Version": "2025-06-18",
        },
        json={"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}},
    )
    assert response.status_code == 200, response.text
    return {tool["name"] for tool in response.json()["result"]["tools"]}


def _simple_server(plugin_id: str, tool: str) -> str:
    return f'''from mcp.server.mcpserver import MCPServer
from mcp.types import ToolAnnotations
from skiplec_sdk.plugin import operation_meta

READ = ToolAnnotations(read_only_hint=True, destructive_hint=False, idempotent_hint=True)
server = MCPServer("{plugin_id}")

@server.tool(annotations=READ, meta=operation_meta("notes:read"))
def {tool}(word: str) -> dict:
    """Echo a word."""
    return {{"word": word}}
'''


def test_app_starts_when_every_plugin_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, make_plugin: MakePlugin, unified_authenticated_client: TestClient
) -> None:
    make_plugin(tmp_path, "broken-kit", package={"engines": {"skiplec": "^9"}})
    make_plugin(tmp_path, "exploding-kit", server="raise RuntimeError('import exploded')\n")
    monkeypatch.setattr(settings, "PLUGINS_DIR", str(tmp_path))

    with unified_authenticated_client as client:
        assert client.get("/api/health").status_code == 200
        goal = client.post("/api/operations/goal.get", json={})
        assert goal.status_code == 200, goal.text
        listed = client.post("/api/operations/plugin.list", json={})
        assert listed.status_code == 200, listed.text
        plugins = {item["id"]: item for item in listed.json()["plugins"]}

    assert set(plugins) == {"broken-kit", "exploding-kit"}
    assert plugins["broken-kit"]["status"] == "failed"
    assert "^9" in plugins["broken-kit"]["error"]
    assert plugins["exploding-kit"]["status"] == "offline"
    assert "import exploded" in plugins["exploding-kit"]["error"]


def test_app_starts_with_all_plugins_disabled(
    monkeypatch: pytest.MonkeyPatch, unified_authenticated_client: TestClient
) -> None:
    monkeypatch.setattr(settings, "PLUGINS_DIR", str(SAMPLE_DIR))
    with _transaction(independent=True) as tx:
        plugin_state.save_setting(tx, UNIFIED_TEST_USER_CLERK_ID, "sample-kit", False)
    token = create_personal_token(_session_user(), name="plugins", write_tier="auto").token

    with unified_authenticated_client as client:
        assert client.get("/api/health").status_code == 200
        listed = client.post("/api/operations/plugin.list", json={})
        assert listed.status_code == 200, listed.text
        view = listed.json()["plugins"][0]
        assert (view["id"], view["status"], view["enabled"]) == ("sample-kit", "ready", False)

        goals = client.post("/api/operations/goal.get", json={})
        assert goals.status_code == 200, goals.text
        assert "sample-kit.outline" not in [goal["name"] for goal in goals.json()["goals"]]

        blocked = client.post("/api/operations/sample-kit.lookup", json={"word": "hello"})
        assert blocked.status_code == 403
        assert blocked.json()["code"] == "plugin_disabled"

        assert any(op["plugin"] == "sample-kit" for op in describe_operations())
        expected = {op["name"] for op in describe_operations() if not op["plugin_only"] and not op["plugin"]}
        tools = _mcp_tools(client, token)

    assert tools == expected
    assert "goal.get" in tools and "sample-kit.lookup" not in tools


@pytest.mark.parametrize(
    ("plugin_id", "source", "reason"),
    [
        (
            "unknown-tool-kit",
            '''from mcp.server.mcpserver import MCPServer
from skiplec_sdk.contributions import Contributions, EventSubscription
from skiplec_sdk.plugin import contribute

server = MCPServer("unknown-tool-kit")
contribute(server, Contributions(events=[EventSubscription(event="note.trashed", tool="absent")]))
''',
            "Unknown MCP tools",
        ),
        (
            "purpose-clash-kit",
            '''from mcp.server.mcpserver import MCPServer
from skiplec_sdk.contributions import Contributions, Purpose
from skiplec_sdk.plugin import contribute

server = MCPServer("purpose-clash-kit")
contribute(server, Contributions(purposes=[Purpose(id="note_generation", usage_label={"en": "Clash"})]))
''',
            "Purpose already registered",
        ),
        (
            "bad-schema-kit",
            '''from mcp.server.mcpserver import MCPServer
from skiplec_sdk.contributions import Contributions, DocumentType
from skiplec_sdk.plugin import contribute

server = MCPServer("bad-schema-kit")
contribute(
    server,
    Contributions(documents=[DocumentType(collection="cards", data_schema={"type": "not-a-type"})]),
)
''',
            "not-a-type",
        ),
    ],
    ids=["unknown-tool", "purpose-clash", "invalid-document-schema"],
)
def test_broken_contributions_leave_registries_unchanged(
    tmp_path: Path, make_plugin: MakePlugin, plugin_id: str, source: str, reason: str
) -> None:
    make_plugin(tmp_path, plugin_id, server=source)
    before = _registries()

    host.start(tmp_path, monitor=False)
    try:
        info = plugin_registry.get_plugin(plugin_id)
        assert info is not None and info.status == "offline"
        assert reason in (info.error or "")
        assert _registries() == before
    finally:
        host.stop()


@pytest.mark.parametrize(
    ("plugin_id", "tool", "package", "source", "reason"),
    [
        (
            "scope-kit",
            "hidden_scope",
            {"skiplec": {"permissions": ["notes:read"]}},
            '''from mcp.server.mcpserver import MCPServer
from mcp.types import ToolAnnotations
from skiplec_sdk.plugin import operation_meta

READ = ToolAnnotations(read_only_hint=True, destructive_hint=False, idempotent_hint=True)
server = MCPServer("scope-kit")

@server.tool(annotations=READ, meta=operation_meta("notes:write"))
def hidden_scope() -> dict:
    """Needs a permission the package does not request."""
    return {}
''',
            "missing plugin permission for scope 'notes:write'",
        ),
        (
            "undo-kit",
            "no_undo",
            {"skiplec": {"permissions": ["notes:write"]}},
            '''from mcp.server.mcpserver import MCPServer
from mcp.types import ToolAnnotations

WRITE = ToolAnnotations(read_only_hint=False, destructive_hint=False, idempotent_hint=False)
server = MCPServer("undo-kit")

@server.tool(annotations=WRITE, meta={"skiplec/scope": "notes:write"})
def no_undo() -> dict:
    """Writes without declaring how to undo."""
    return {}
''',
            "write tools must declare skiplec/undo",
        ),
    ],
    ids=["scope-not-permitted", "write-without-undo"],
)
def test_invalid_tool_declarations_keep_the_plugin_offline(
    tmp_path: Path,
    make_plugin: MakePlugin,
    plugin_id: str,
    tool: str,
    package: dict[str, Any],
    source: str,
    reason: str,
) -> None:
    make_plugin(tmp_path, plugin_id, package=package, server=source)

    host.start(tmp_path, monitor=False)
    try:
        info = plugin_registry.get_plugin(plugin_id)
        assert info is not None and info.status == "offline"
        assert reason in (info.error or "")
        assert f"{plugin_id}.{tool}" not in ops.operation_names()
    finally:
        host.stop()


def test_tool_failures_map_to_plugin_error(
    plugin_host: Any, unified_authenticated_client: TestClient
) -> None:
    boom = unified_authenticated_client.post("/api/operations/sample-kit.boom", json={})
    assert boom.status_code == 502
    assert boom.json()["code"] == "plugin_error"
    assert "secret detail" not in boom.text

    refused = unified_authenticated_client.post("/api/operations/sample-kit.refuse", json={})
    assert refused.status_code == 502
    assert refused.json()["code"] == "plugin_error"
    assert refused.json()["detail"] == "Pick another word"

    lookup = unified_authenticated_client.post("/api/operations/sample-kit.lookup", json={"word": "hello"})
    assert lookup.status_code == 200
    assert lookup.json() == {"word": "hello", "length": 5}


def test_tool_arguments_must_match_schema(plugin_host: Any, unified_authenticated_client: TestClient) -> None:
    response = unified_authenticated_client.post("/api/operations/sample-kit.lookup", json={"word": 123})
    assert response.status_code == 422
    body = response.json()
    assert body["code"] == "invalid_input"
    assert ["word"] in [issue["loc"] for issue in body["details"]]


class _UnavailableClient:
    def __init__(self, *args: Any, **kwargs: Any) -> None:
        pass

    async def __aenter__(self) -> _UnavailableClient:
        raise ConnectionError("connection refused")

    async def __aexit__(self, *exc: Any) -> bool:
        return False


def test_unavailable_server_goes_offline_and_recovers(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    make_plugin: MakePlugin,
    unified_authenticated_client: TestClient,
) -> None:
    make_plugin(tmp_path, "flaky-kit", server=_simple_server("flaky-kit", "ping"))
    make_plugin(tmp_path, "steady-kit", server=_simple_server("steady-kit", "pong"))

    host.start(tmp_path, monitor=False)
    try:
        assert plugin_registry.get_plugin("flaky-kit").status == "ready"
        assert plugin_registry.get_plugin("steady-kit").status == "ready"
        ok = unified_authenticated_client.post("/api/operations/flaky-kit.ping", json={"word": "a"})
        assert ok.status_code == 200, ok.text
        steady = unified_authenticated_client.post("/api/operations/steady-kit.pong", json={"word": "b"})
        assert steady.status_code == 200, steady.text

        import mcp.client.client as mcp_client

        with monkeypatch.context() as patch:
            patch.setattr(mcp_client, "Client", _UnavailableClient)
            failed = unified_authenticated_client.post("/api/operations/flaky-kit.ping", json={"word": "a"})

        assert failed.status_code == 503
        assert failed.json()["code"] == "unavailable"
        names = {op["name"] for op in describe_operations()}
        assert "flaky-kit.ping" not in names
        assert "steady-kit.pong" in names
        offline = plugin_registry.get_plugin("flaky-kit")
        assert offline is not None and offline.status == "offline"
        assert "connection refused" in (offline.error or "")

        host.ensure_ready("flaky-kit")
        assert plugin_registry.get_plugin("flaky-kit").status == "ready"
        recovered = unified_authenticated_client.post("/api/operations/flaky-kit.ping", json={"word": "a"})
        assert recovered.status_code == 200
        assert "flaky-kit.ping" in {op["name"] for op in describe_operations()}
    finally:
        host.stop()


def test_tool_timeout_revokes_the_token_it_held(tmp_path: Path, make_plugin: MakePlugin) -> None:
    source = '''import threading
from mcp.server.mcpserver import Context, MCPServer
from mcp.types import ToolAnnotations
from skiplec_sdk.plugin import operation_meta

READ = ToolAnnotations(read_only_hint=True, destructive_hint=False, idempotent_hint=True)
RELEASE = threading.Event()
CAPTURED = threading.Event()
TOKENS: list[str] = []
server = MCPServer("slow-kit")

@server.tool(annotations=READ, meta=operation_meta("notes:read"))
def slow(ctx: Context) -> dict:
    """Hold the call past its timeout."""
    meta = ctx.request_context.meta or {}
    TOKENS.append(meta.get("skiplec/token", ""))
    CAPTURED.set()
    RELEASE.wait(30)
    return {"done": True}
'''
    make_plugin(tmp_path, "slow-kit", server=source)
    host.start(tmp_path, monitor=False)
    module = importlib.import_module("skiplec_plugin_slow_kit")
    try:
        assert plugin_registry.get_plugin("slow-kit").status == "ready"
        caller = OperationCaller.session(_session_user())
        with pytest.raises(OperationError) as caught:
            host.invoke("slow-kit", "slow", {}, caller, read_only=True, timeout=0.2)
        assert caught.value.status_code == 502
        assert caught.value.code == "plugin_error"
        assert "timed out" in str(caught.value.detail)
        assert module.CAPTURED.wait(timeout=5)
        token = module.TOKENS[0]
        assert token
        with httpx.Client(
            base_url="http://skiplec",
            transport=KernelTransport(),
            headers={"Authorization": f"Bearer {token}"},
        ) as http:
            response = http.post("/operations/goal.get", json={})
        assert response.status_code == 401
        assert response.json()["code"] == "invalid_token"
    finally:
        module.RELEASE.set()
        host.stop()


def test_api_and_worker_register_the_same_operations(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(settings, "PLUGINS_DIR", str(SAMPLE_DIR))
    with TestClient(app):
        api_operations = describe_operations()
    assert any(op["plugin"] == "sample-kit" for op in api_operations)

    from app.core.celery_app import start_plugins

    try:
        start_plugins()
        worker_operations = describe_operations()
    finally:
        host.stop()
    assert worker_operations == api_operations


def test_goal_and_recipe_show_the_sample_outline(plugin_host: Any, unified_authenticated_client: TestClient) -> None:
    goals = unified_authenticated_client.post("/api/operations/goal.get", json={})
    assert goals.status_code == 200, goals.text
    assert "sample-kit.outline" in [goal["name"] for goal in goals.json()["goals"]]

    goal = unified_authenticated_client.post("/api/operations/goal.get", json={"name": "sample-kit.outline"})
    assert goal.status_code == 200, goal.text
    (detail,) = goal.json()["goals"]
    assert (detail["name"], detail["recipe"], detail["target"]) == (
        "sample-kit.outline",
        "sample-kit.outline",
        "sample.final",
    )

    recipe = unified_authenticated_client.post("/api/operations/recipe.get", json={"name": "sample-kit.outline"})
    assert recipe.status_code == 200, recipe.text
    steps = recipe.json()["steps"]
    assert [step["name"] for step in steps] == ["outline", "polish"]
    assert [step["produces"] for step in steps] == ["sample.outline", "sample.final"]

    operations = {op["name"]: op for op in describe_operations()}
    assert operations["sample-kit.digest"]["mode"] == "job"
    assert operations["sample-kit.build"]["mode"] == "job"
