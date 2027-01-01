"""Plugin grants, permission intersection, proposals, validation and workspace limits."""

from __future__ import annotations

import json
import shutil
import sys
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import timedelta
from pathlib import Path
from types import ModuleType
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient
from skiplec_sdk.client import OperationError
from skiplec_sdk.plugin import PluginClient

from app.agent_sessions import store as turns
from app.auth.access_tokens import create_personal_token, issue_session_token
from app.auth.dependencies import current_user_for_id
from app.auth.service import create_access_token
from app.core.config import settings
from app.kernel import plugin_registry
from app.kernel.operations import ALL_SCOPES, OperationCaller, execute_operation
from app.llm.model_defaults_service import save_model_default
from app.main import app
from app.mcp_server.resources import artifact_uri
from app.notes import note_store
from app.plugin_host import runtime
from app.plugin_host.tokens import KernelTransport, plugin_token
from tests.conftest import create_user, store_endpoint
from tests.gateway.conftest import gateway_http  # noqa: F401

SAMPLE_DIR = Path(__file__).resolve().parent / "plugins"
LEGACY = "2025-06-18"
NOTE_TASK = "abc12345"
PLUGIN_SCOPES = (
    "notes:read",
    "notes:write",
    "plugin_documents:read",
    "plugin_documents:write",
    "models:invoke",
    "agents:run",
    "agents:read",
    "jobs:run",
    "jobs:read",
)
PROBE_SERVER = '''from mcp.server.mcpserver import Context, MCPServer
from mcp.types import ToolAnnotations
from skiplec_sdk.plugin import client, operation_meta

READ = ToolAnnotations(read_only_hint=True, destructive_hint=False, idempotent_hint=True)
server = MCPServer("probe-kit")


@server.tool(annotations=READ, meta=operation_meta("notes:read"))
def peek(ctx: Context, job_id: str) -> dict:
    """Read a job through another plugin's boundary."""
    return client(ctx).call("job.get", {"job_id": job_id})
'''
NARROW_SERVER = '''from mcp.server.mcpserver import Context, MCPServer
from mcp.types import ToolAnnotations
from skiplec_sdk.plugin import client, operation_meta

READ = ToolAnnotations(read_only_hint=True, destructive_hint=False, idempotent_hint=True)
server = MCPServer("narrow-kit")


@server.tool(annotations=READ, meta=operation_meta("notes:read"))
def list_through_kernel(ctx: Context) -> dict:
    """Call a kernel Operation the plugin has no permission for."""
    return client(ctx).call("plugin_document.list", {})
'''

MakePlugin = Any


@pytest.fixture
def user(data_tmp_path):
    username = data_tmp_path.parent.name
    current = current_user_for_id(create_user(username))
    assert current is not None
    return current


def _session_client(user) -> TestClient:
    client = TestClient(app, follow_redirects=False)
    client.cookies.set(
        settings.AUTH_COOKIE_NAME,
        create_access_token(clerk_user_id=user.clerk_user_id, username=user.username),
    )
    return client


def _post(api: TestClient, token: str, method: str = "tools/list", params: dict | None = None) -> Any:
    response = api.post(
        "/api/mcp",
        headers={
            "Accept": "application/json, text/event-stream",
            "Authorization": f"Bearer {token}",
            "MCP-Protocol-Version": LEGACY,
        },
        json={"jsonrpc": "2.0", "id": 1, "method": method, "params": params or {}},
    )
    assert response.status_code == 200, response.text
    return response.json()["result"]


def _tools(api: TestClient, token: str) -> dict[str, Any]:
    return {item["name"]: item for item in _post(api, token)["tools"]}


def _call(api: TestClient, token: str, name: str, arguments: dict, *, error: int | None = None) -> Any:
    result = _post(api, token, "tools/call", {"name": name, "arguments": arguments})
    body = json.loads(result["content"][0]["text"])
    if error is not None:
        assert result["isError"] and body["status"] == error, body
        return body
    assert not result.get("isError") and result["structuredContent"] == body, body
    return result


def _remove_modules(tmp_path: Path, *plugin_ids: str) -> None:
    for plugin_id in plugin_ids:
        sys.modules.pop("skiplec_plugin_" + plugin_id.replace("-", "_"), None)
        server_dir = str((tmp_path / plugin_id / "server").resolve())
        while server_dir in sys.path:
            sys.path.remove(server_dir)


@contextmanager
def _plugin_client(
    user, *, write_tier: str = "auto", read_only: bool = False, plugin_id: str = "sample-kit"
) -> Iterator[PluginClient]:
    """A sample-kit grant for Operations the sample tools cannot shape directly."""
    info = plugin_registry.get_plugin(plugin_id)
    assert info is not None and info.status == "ready", info
    caller = OperationCaller(user, ALL_SCOPES, write_tier=write_tier)
    with plugin_token(info, caller, read_only=read_only, ttl=30.0) as token:
        with httpx.Client(
            base_url="http://skiplec",
            transport=KernelTransport(),
            headers={"Authorization": f"Bearer {token}"},
        ) as http:
            yield PluginClient(http)


def _plugin_session_token(user, workspaces: list[str], *, write_tier: str = "auto") -> str:
    turn_id = uuid.uuid4().hex
    turns.start(
        turn_id=turn_id,
        session_id=turn_id,
        conversation_id=None,
        clerk_user_id=user.clerk_user_id,
        kind="plugin",
        provider="pi",
        request={"plugin_id": "sample-kit"},
        owner="test-session",
    )
    return issue_session_token(
        user,
        turn_id=turn_id,
        workspaces=workspaces,
        ttl=timedelta(minutes=5),
        scopes=PLUGIN_SCOPES,
        write_tier=write_tier,
    ).token


def _two_workspaces(user) -> list[str]:
    return [
        f"users/{user.username}/plugin_documents",
        f"users/{user.username}/tasks/other-card",
    ]


@pytest.fixture
def api(sample: ModuleType, monkeypatch: pytest.MonkeyPatch, user) -> Iterator[TestClient]:
    monkeypatch.setattr(settings, "PLUGINS_DIR", str(SAMPLE_DIR))
    with _session_client(user) as client:
        info = plugin_registry.get_plugin("sample-kit")
        assert info is not None and info.status == "ready", info
        yield client


@pytest.fixture
def plugged_api(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, make_plugin: MakePlugin, user
) -> Iterator[TestClient]:
    _prepare_plugins(tmp_path, monkeypatch, make_plugin)
    client = _session_client(user)
    try:
        with client:
            for plugin_id in ("sample-kit", "probe-kit", "narrow-kit"):
                info = plugin_registry.get_plugin(plugin_id)
                assert info is not None and info.status == "ready", info
            yield client
    finally:
        _remove_modules(tmp_path, "sample-kit", "probe-kit", "narrow-kit")


def _prepare_plugins(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, make_plugin: MakePlugin) -> None:
    shutil.copytree(SAMPLE_DIR / "sample-kit", tmp_path / "sample-kit")
    copy_server = str((tmp_path / "sample-kit" / "server").resolve())
    if copy_server in sys.path:
        sys.path.remove(copy_server)
    sys.path.insert(0, copy_server)
    sys.modules.pop("skiplec_plugin_sample_kit", None)
    make_plugin(
        tmp_path,
        "probe-kit",
        package={"skiplec": {"permissions": ["notes:read", "jobs:read"]}},
        server=PROBE_SERVER,
    )
    make_plugin(tmp_path, "narrow-kit", server=NARROW_SERVER)
    monkeypatch.setattr(settings, "PLUGINS_DIR", str(tmp_path))
    monkeypatch.setattr("app.paper_reader.settings_service.read_legacy_translation_model", lambda _u: None)


@pytest.fixture
def local_user(self_hosted_edition) -> Any:
    current = current_user_for_id(settings.LOCAL_USER_CLERK_ID)
    assert current is not None
    return current


@pytest.fixture
def restricted_api(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, make_plugin: MakePlugin, local_user
) -> Iterator[TestClient]:
    _prepare_plugins(tmp_path, monkeypatch, make_plugin)
    client = _session_client(local_user)
    try:
        with client:
            for plugin_id in ("sample-kit", "probe-kit", "narrow-kit"):
                info = plugin_registry.get_plugin(plugin_id)
                assert info is not None and info.status == "ready", info
            yield client
    finally:
        _remove_modules(tmp_path, "sample-kit", "probe-kit", "narrow-kit")


@pytest.fixture
def model_api(
    restricted_api: TestClient, local_user, gateway_http  # noqa: F811
) -> Iterator[tuple[TestClient, str]]:
    endpoint_id = f"mine-{uuid.uuid4().hex[:8]}"
    store_endpoint(local_user.clerk_user_id, endpoint_id, model_ids=["m1"], default_model="m1")
    for purpose in ("sample_summary", "sample_chat"):
        save_model_default(local_user.clerk_user_id, local_user.username, purpose, endpoint_id, "m1")

    def respond(request: httpx.Request) -> httpx.Response:
        return httpx.Response(
            200,
            json={
                "choices": [{"message": {"content": "summary"}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 10, "completion_tokens": 2, "total_tokens": 12},
            },
            request=request,
        )

    gateway_http["handler"] = respond
    yield restricted_api, endpoint_id
    with turns.transaction() as tx:
        tx.execute("DELETE FROM agent_turns WHERE clerk_user_id = :user", {"user": local_user.clerk_user_id})


def _checkpoints(api: TestClient, user) -> list[dict[str, Any]]:
    response = api.post(
        "/api/operations/checkpoint.list",
        json={"workspace": f"users/{user.username}/plugin_documents"},
    )
    assert response.status_code == 200, response.text
    return response.json()["checkpoints"]


def test_auto_save_card_records_plugin_identity_and_mcp_group(api: TestClient, user) -> None:
    saved = api.post("/api/operations/sample-kit.save_card", json={"key": "rest-card", "front": "From REST"})
    assert saved.status_code == 200, saved.text
    created = saved.json()
    assert (created["plugin_id"], created["collection"], created["key"], created["version"]) == (
        "sample-kit",
        "cards",
        "rest-card",
        1,
    )
    checkpoint = next(item for item in _checkpoints(api, user) if item["key"] == "rest-card")
    assert (checkpoint["writer_type"], checkpoint["writer_id"], checkpoint["version_after"]) == (
        "plugin",
        "sample-kit",
        1,
    )
    assert checkpoint["group_id"]

    token = create_personal_token(user, name="auto", write_tier="auto").token
    result = _call(api, token, "sample-kit.save_card", {"key": "mcp-card", "front": "From MCP"})
    assert result["structuredContent"]["plugin_id"] == "sample-kit"
    links = [block for block in result["content"] if block["type"] == "resource_link"]
    assert [link["uri"] for link in links] == [
        artifact_uri(f"users/{user.username}/plugin_documents", "plugin.sample-kit.cards", "mcp-card", 1)
    ]


def test_read_only_tool_cannot_write_and_read_token_hides_save_card(api: TestClient, user) -> None:
    sneaky = api.post("/api/operations/sample-kit.sneaky_write", json={"key": "sneaky"})
    assert sneaky.status_code == 502
    body = sneaky.json()
    assert body["code"] == "plugin_error"
    assert "read-only" in body["detail"]
    listed = api.post("/api/operations/plugin_document.list", json={"collection": "cards", "key": "sneaky"})
    assert listed.json()["total"] == 0

    token = create_personal_token(user, name="read", write_tier="read").token
    assert "sample-kit.save_card" not in _tools(api, token)
    error = _call(api, token, "sample-kit.save_card", {"key": "ro", "front": "No"}, error=403)
    assert error["code"] == "forbidden"
    assert "read-only" in error["detail"]
    assert api.post("/api/operations/plugin_document.list", json={"collection": "cards", "key": "ro"}).json()[
        "total"
    ] == 0


def test_mcp_token_scope_intersects_plugin_permissions(api: TestClient, user) -> None:
    token = create_personal_token(user, name="notes", write_tier="auto", scopes=["notes:read"]).token
    tools = _tools(api, token)
    assert "sample-kit.lookup" in tools
    assert "sample-kit.list_cards" not in tools
    assert _call(api, token, "sample-kit.lookup", {"word": "hi"})["structuredContent"] == {
        "word": "hi",
        "length": 2,
    }
    error = _call(api, token, "sample-kit.list_cards", {}, error=403)
    assert error["code"] == "forbidden"
    assert "plugin_documents:read" in error["detail"]


def test_plugin_permissions_cap_inner_kernel_operations(plugged_api: TestClient) -> None:
    response = plugged_api.post("/api/operations/narrow-kit.list_through_kernel", json={})
    assert response.status_code == 502
    body = response.json()
    assert body["code"] == "plugin_error"
    assert "Missing scope: plugin_documents:read" in body["detail"]


def test_propose_save_card_becomes_pending_and_applies_as_plugin(api: TestClient, user) -> None:
    token = create_personal_token(user, name="propose", write_tier="propose").token
    pending = _call(api, token, "sample-kit.save_card", {"key": "proposed", "front": "Proposed"})[
        "structuredContent"
    ]
    assert (pending["status"], pending["operation"]) == ("pending", "sample-kit.save_card")
    proposal_id = pending["proposal_id"]
    assert (
        api.post("/api/operations/plugin_document.list", json={"collection": "cards", "key": "proposed"}).json()["total"]
        == 0
    )

    applied = api.post(f"/api/proposals/{proposal_id}/apply")
    assert applied.status_code == 200, applied.text
    decision = applied.json()
    assert decision["status"] == "applied"
    assert decision["result"]["plugin_id"] == "sample-kit"
    assert decision["result"]["version"] == 1
    checkpoint = next(item for item in _checkpoints(api, user) if item["key"] == "proposed")
    assert (checkpoint["writer_type"], checkpoint["writer_id"]) == ("plugin", "sample-kit")


def test_plugin_token_cannot_read_or_delete_another_plugins_document(api: TestClient, user) -> None:
    other = execute_operation(
        "plugin_document.put",
        {
            "collection": "cards",
            "key": "foreign",
            "title": "Foreign",
            "markdown": "# Foreign\n",
            "data": {"front": "Foreign"},
            "links": [],
            "base_version": 0,
        },
        OperationCaller(user, ALL_SCOPES, plugin_id="other-kit"),
    )
    other_id = other.id
    with _plugin_client(user) as sdk:
        with pytest.raises(OperationError) as read_error:
            sdk.call("plugin_document.get", {"document_id": other_id})
        assert (read_error.value.status, read_error.value.code) == (404, "not_found")
        with pytest.raises(OperationError) as delete_error:
            sdk.call("plugin_document.delete", {"document_id": other_id})
        assert (delete_error.value.status, delete_error.value.code) == (404, "not_found")
    kept = api.post("/api/operations/plugin_document.get", json={"document_id": other_id})
    assert kept.status_code == 200, kept.text
    assert kept.json()["plugin_id"] == "other-kit"


def test_plugin_token_is_revoked_after_the_tool_call_returns(api: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    seen: list[str | None] = []
    original = runtime.call_tool

    def capture(server: Any, name: str, arguments: dict[str, Any], **kwargs: Any) -> dict[str, Any]:
        seen.append(kwargs.get("token"))
        return original(server, name, arguments, **kwargs)

    monkeypatch.setattr(runtime, "call_tool", capture)
    response = api.post("/api/operations/sample-kit.lookup", json={"word": "hi"})
    assert response.status_code == 200, response.text
    assert len(seen) == 1 and seen[0] and seen[0].startswith("skpp_")
    with httpx.Client(base_url="http://skiplec", transport=KernelTransport()) as http:
        expired = http.post("/operations/goal.get", json={}, headers={"Authorization": f"Bearer {seen[0]}"})
    assert expired.status_code == 401
    assert expired.json() == {"code": "invalid_token", "status": 401, "detail": "Invalid or expired plugin token"}


def test_document_type_rejections_leave_the_current_version_unchanged(api: TestClient, user) -> None:
    with _plugin_client(user) as sdk:
        created = sdk.call(
            "plugin_document.put",
            {
                "collection": "cards",
                "key": "typed",
                "title": "Typed",
                "markdown": "Original",
                "data": {"front": "Original"},
                "links": [],
                "base_version": 0,
            },
        )
        assert (created["version"], created["plugin_id"]) == (1, "sample-kit")
        document_id = created["id"]
        with pytest.raises(OperationError) as schema_error:
            sdk.call(
                "plugin_document.put",
                {
                    "collection": "cards",
                    "key": "typed",
                    "title": "Bad schema",
                    "markdown": "Bad schema",
                    "data": {"front": 42},
                    "links": [],
                    "base_version": 1,
                },
            )
        assert (schema_error.value.status, schema_error.value.code) == (422, "invalid_input")
        assert schema_error.value.details["path"] == "data.front"
        with pytest.raises(OperationError) as validator_error:
            sdk.call(
                "plugin_document.put",
                {
                    "collection": "cards",
                    "key": "typed",
                    "title": "Bad validator",
                    "markdown": "Bad validator",
                    "data": {"front": "bad front"},
                    "links": [],
                    "base_version": 1,
                },
            )
        assert (validator_error.value.status, validator_error.value.code) == (422, "validation_failed")
        assert [issue["code"] for issue in validator_error.value.details["issues"]] == ["bad_front"]
        current = sdk.call("plugin_document.get", {"document_id": document_id})
        assert (current["version"], current["data"]) == (1, {"front": "Original"})
        history = sdk.call("plugin_document.history", {"document_id": document_id})
        assert [item["version"] for item in history["versions"]] == [1]


def test_kernel_transport_errors_match_rest(api: TestClient, user, data_tmp_path: Path) -> None:
    (data_tmp_path / NOTE_TASK).mkdir()
    note_store.save_note(user.username, NOTE_TASK, "old\n", source="import")
    current = note_store.read_current_note(user.username, NOTE_TASK)
    assert current is not None
    payload = {"task_id": NOTE_TASK, "content": "new\n", "base_version": current.version + 1}
    rest = api.post("/api/operations/note.propose_edit", json=payload)
    assert rest.status_code == 409
    rest_body = rest.json()
    assert rest_body["code"] == "conflict"
    assert rest_body["details"] == {"server_version": current.version}
    with _plugin_client(user) as sdk:
        with pytest.raises(OperationError) as failed:
            sdk.call("note.propose_edit", payload)
    error = failed.value
    assert (error.status, error.code) == (rest.status_code, rest_body["code"])
    assert error.detail == rest_body["detail"]
    assert error.details == rest_body["details"]


@pytest.mark.parametrize("mode", ["empty", "two"])
def test_restricted_plugin_caller_uses_its_models_agents_and_jobs(
    model_api: tuple[TestClient, str], local_user, mode: str
) -> None:
    api, endpoint_id = model_api
    user = local_user
    workspaces = [] if mode == "empty" else _two_workspaces(user)
    token = _plugin_session_token(user, workspaces)

    reply = _call(
        api,
        token,
        "model.invoke",
        {"purpose": "sample_summary", "messages": [{"role": "user", "content": "Summarize"}]},
    )["structuredContent"]
    assert (reply["text"], reply["model"], reply["provider"]) == ("summary", "m1", endpoint_id)
    assert (reply["prompt_tokens"], reply["completion_tokens"]) == (10, 2)

    agent = _call(
        api,
        token,
        "agent.start",
        {
            "purpose": "sample_chat",
            "messages": [{"role": "user", "content": "Answer me"}],
            "workspaces": workspaces,
        },
    )["structuredContent"]
    assert agent["status"] == "queued" and agent["turn_id"]

    started = _call(api, token, "sample-kit.digest", {"words": ["alpha"]})["structuredContent"]
    job_id = started["job_id"]
    view = _call(api, token, "job.get", {"job_id": job_id})["structuredContent"]
    assert (view["task_id"], view["status"]) == (job_id, "pending")
    blocked = _call(api, token, "probe-kit.peek", {"job_id": job_id}, error=403)
    assert blocked["code"] == "forbidden"
    assert blocked["detail"] == "Operation outside the token workspace"
    cancelled = _call(api, token, "job.cancel", {"job_id": job_id})["structuredContent"]
    assert "cancellation requested" in cancelled["message"]
    after = _call(api, token, "job.get", {"job_id": job_id})["structuredContent"]
    assert after["status"] == "cancelled"


@pytest.mark.parametrize("mode", ["empty", "two"])
def test_restricted_plugin_caller_cannot_start_agents_outside_its_workspaces(
    model_api: tuple[TestClient, str], local_user, mode: str
) -> None:
    api, _ = model_api
    user = local_user
    workspaces = [] if mode == "empty" else _two_workspaces(user)
    token = _plugin_session_token(user, workspaces)
    outside = f"users/{user.username}/tasks/outside"
    error = _call(
        api,
        token,
        "agent.start",
        {
            "purpose": "sample_chat",
            "messages": [{"role": "user", "content": "Escape"}],
            "workspaces": [outside],
        },
        error=403,
    )
    assert error["code"] == "forbidden"
    assert error["detail"] == "Operation outside the token workspace"


@pytest.mark.parametrize(
    ("tier", "mode"),
    [("auto", "empty"), ("auto", "two"), ("propose", "empty")],
    ids=["auto-empty", "auto-two", "propose-empty"],
)
def test_restricted_plugin_caller_cannot_start_a_workspace_bound_kernel_job(
    model_api: tuple[TestClient, str], local_user, tier: str, mode: str
) -> None:
    api, _ = model_api
    user = local_user
    workspaces = [] if mode == "empty" else _two_workspaces(user)
    token = _plugin_session_token(user, workspaces, write_tier=tier)
    error = _call(api, token, "note.plan_outline", {"task_id": NOTE_TASK}, error=403)
    assert error["code"] == "forbidden"
    assert error["detail"] == "Operation outside the token workspace"
    assert api.get("/api/proposals", params={"status": "pending"}).json() == []
