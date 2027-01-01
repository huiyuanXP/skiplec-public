"""Plugin enablement: manifest defaults, account settings, visibility and package boundaries."""

from __future__ import annotations

import ast
import json
import shutil
import sys
from collections.abc import Callable, Iterator
from pathlib import Path
from types import ModuleType
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.auth.access_tokens import create_personal_token
from app.auth.dependencies import current_user_for_id
from app.auth.service import create_access_token
from app.core.config import settings
from app.kernel import plugin_registry
from app.kernel.operations import ALL_SCOPES, OperationCaller, OperationError, execute_operation
from app.llm.model_catalog import load_model_catalog
from app.main import app
from app.notes.trash_store import _transaction
from tests.conftest import create_user, store_endpoint

SAMPLE_DIR = Path(__file__).resolve().parent / "plugins"
REPO_ROOT = Path(__file__).resolve().parents[3]
LEGACY = "2025-06-18"
KIT_B_SERVER = '''from mcp.server.mcpserver import MCPServer
from mcp.types import ToolAnnotations
from skiplec_sdk.contributions import Budget, Contributions, Purpose, Recipe, RecipeStep
from skiplec_sdk.plugin import contribute, operation_meta

READ = ToolAnnotations(read_only_hint=True, destructive_hint=False, idempotent_hint=True)
server = MCPServer("kit-b")


@server.tool(annotations=READ, meta=operation_meta("notes:read"))
def ping() -> dict:
    """Answer from the second plugin."""
    return {"pong": True}


@server.tool(annotations=READ, meta=operation_meta("notes:read"))
def draft(input: dict, results: dict) -> dict:
    """Draft the recipe output."""
    return {"draft": input.get("topic", "")}


contribute(
    server,
    Contributions(
        purposes=[Purpose(id="kit_b_review", usage_label={"en": "Kit B review"})],
        recipes=[
            Recipe(
                name="flow",
                description="Run the second plugin's recipe.",
                purpose="kit_b_review",
                steps=[
                    RecipeStep(
                        name="draft",
                        description="Draft the flow.",
                        prompt="Draft the flow.",
                        inputs=["kit_b.input"],
                        produces="kit_b.final",
                        tool="draft",
                    )
                ],
                target="kit_b.final",
                sources=["kit_b.input"],
                budget=Budget(tokens=1000, minutes=1, submissions=1),
            )
        ],
    ),
)
'''

MakePlugin = Callable[..., Path]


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


def _event_rows(user_id: str) -> list[str]:
    with _transaction() as tx:
        rows = tx.query(
            "SELECT event FROM plugin_events WHERE clerk_user_id = CAST(:user AS text) ORDER BY id",
            {"user": user_id},
        )
    return [row["event"] for row in rows]


def _defaults(client: TestClient) -> dict[str, Any]:
    response = client.get("/api/settings/model-defaults")
    assert response.status_code == 200, response.text
    return response.json()["defaults"]


def _save_default(client: TestClient, purpose: str) -> Any:
    response = client.put(
        f"/api/settings/model-defaults/{purpose}",
        json={"endpoint_id": "mine", "model": "m1"},
    )
    assert response.status_code == 200, response.text
    return response.json()["defaults"][purpose]


@pytest.fixture
def api(sample: ModuleType, monkeypatch: pytest.MonkeyPatch, user):
    monkeypatch.setattr(settings, "PLUGINS_DIR", str(SAMPLE_DIR))
    with _session_client(user) as client:
        info = plugin_registry.get_plugin("sample-kit")
        assert info is not None and info.status == "ready", info
        yield client


@pytest.fixture
def local_user(self_hosted_edition) -> Any:
    current = current_user_for_id(settings.LOCAL_USER_CLERK_ID)
    assert current is not None
    return current


@pytest.fixture
def ab_api(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    make_plugin: MakePlugin,
    local_user,
) -> Iterator[TestClient]:
    shutil.copytree(SAMPLE_DIR / "sample-kit", tmp_path / "sample-kit")
    copy_server = str((tmp_path / "sample-kit" / "server").resolve())
    if copy_server in sys.path:
        sys.path.remove(copy_server)
    sys.path.insert(0, copy_server)
    sys.modules.pop("skiplec_plugin_sample_kit", None)
    make_plugin(tmp_path, "kit-b", server=KIT_B_SERVER)
    monkeypatch.setattr(settings, "PLUGINS_DIR", str(tmp_path))
    monkeypatch.setattr("app.paper_reader.settings_service.read_legacy_translation_model", lambda _u: None)
    client = _session_client(local_user)
    try:
        with client:
            sample = plugin_registry.get_plugin("sample-kit")
            kit_b = plugin_registry.get_plugin("kit-b")
            assert sample is not None and sample.status == "ready", sample
            assert kit_b is not None and kit_b.status == "ready", kit_b
            yield client
    finally:
        _remove_modules(tmp_path, "sample-kit", "kit-b")


def test_default_enabled_comes_from_the_package_manifest(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, make_plugin: MakePlugin, user
) -> None:
    make_plugin(tmp_path, "on-kit")
    make_plugin(tmp_path, "off-kit", package={"skiplec": {"defaultEnabled": False}})
    monkeypatch.setattr(settings, "PLUGINS_DIR", str(tmp_path))
    try:
        with _session_client(user) as client:
            listed = client.post("/api/operations/plugin.list", json={})
            assert listed.status_code == 200, listed.text
            views = {item["id"]: item for item in listed.json()["plugins"]}
    finally:
        _remove_modules(tmp_path, "on-kit", "off-kit")

    assert (views["on-kit"]["enabled"], views["on-kit"]["default_enabled"]) == (True, True)
    assert (views["off-kit"]["enabled"], views["off-kit"]["default_enabled"]) == (False, False)


def test_plugin_list_counts_documents_and_keeps_uninstalled_plugin_documents_readable(
    api: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    client = api
    saved = client.post("/api/operations/sample-kit.save_card", json={"key": "kept", "front": "Kept"})
    assert saved.status_code == 200, saved.text
    document_id = saved.json()["id"]

    listed = client.post("/api/operations/plugin.list", json={})
    assert listed.status_code == 200, listed.text
    views = {item["id"]: item for item in listed.json()["plugins"]}
    assert views["sample-kit"]["document_count"] == 1
    assert listed.json()["uninstalled"] == []

    monkeypatch.delitem(plugin_registry._plugins, "sample-kit")
    listed = client.post("/api/operations/plugin.list", json={})
    assert listed.status_code == 200, listed.text
    body = listed.json()
    assert body["plugins"] == []
    assert [
        (item["id"], item["titles"], item["document_count"]) for item in body["uninstalled"]
    ] == [("sample-kit", {"en": "Sample Kit", "zh": "示例工具包"}, 1)]
    assert body["uninstalled"][0]["updated_at"]

    document = client.post("/api/operations/plugin_document.get", json={"document_id": document_id})
    assert document.status_code == 200, document.text
    assert (document.json()["plugin_id"], document.json()["data"]) == ("sample-kit", {"front": "Kept"})


def test_failed_plugin_rejects_enablement_changes_until_fixed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, make_plugin: MakePlugin, user
) -> None:
    make_plugin(tmp_path, "broken-kit", package={"engines": {"skiplec": "^9"}})
    monkeypatch.setattr(settings, "PLUGINS_DIR", str(tmp_path))
    try:
        with _session_client(user) as client:
            listed = client.post("/api/operations/plugin.list", json={})
            assert listed.status_code == 200, listed.text
            view = next(item for item in listed.json()["plugins"] if item["id"] == "broken-kit")
            assert view["status"] == "failed"

            toggled = client.post(
                "/api/operations/plugin.set_enabled", json={"plugin_id": "broken-kit", "enabled": False}
            )
            assert toggled.status_code == 409, toggled.text
            assert toggled.json()["code"] == "conflict"
            assert "restart" in toggled.json()["detail"]

            retried = client.post("/api/operations/plugin.retry_events", json={"plugin_id": "broken-kit"})
            assert retried.status_code == 200, retried.text
            assert retried.json() == {"retried": 0}
    finally:
        _remove_modules(tmp_path, "broken-kit")


def test_disabling_one_plugin_hides_only_its_features_and_reenabling_restores_them(
    ab_api: TestClient, local_user
) -> None:
    client = ab_api
    user = local_user
    store_endpoint(user.clerk_user_id, "mine", model_ids=["m1"], default_model="m1")

    saved_doc = client.post(
        "/api/operations/sample-kit.save_card", json={"key": "kept", "front": "Kept"}
    )
    assert saved_doc.status_code == 200, saved_doc.text
    document_id = saved_doc.json()["id"]

    assert _save_default(client, "sample_summary")["source"] == "saved"
    assert _save_default(client, "kit_b_review")["source"] == "saved"
    token = create_personal_token(user, name="enablement", write_tier="auto").token

    disabled = client.post(
        "/api/operations/plugin.set_enabled", json={"plugin_id": "sample-kit", "enabled": False}
    )
    assert disabled.status_code == 200, disabled.text
    assert disabled.json()["enabled"] is False

    blocked = client.post("/api/operations/sample-kit.lookup", json={"word": "hi"})
    assert blocked.status_code == 403
    assert blocked.json()["code"] == "plugin_disabled"
    healthy = client.post("/api/operations/kit-b.ping", json={})
    assert healthy.status_code == 200 and healthy.json() == {"pong": True}

    tools = _tools(client, token)
    assert "sample-kit.lookup" not in tools
    assert "kit-b.ping" in tools
    assert _call(client, token, "kit-b.ping", {})["structuredContent"] == {"pong": True}
    hidden_call = _call(client, token, "sample-kit.lookup", {"word": "hi"}, error=403)
    assert hidden_call["code"] == "plugin_disabled"

    goals = client.post("/api/operations/goal.get", json={})
    assert goals.status_code == 200, goals.text
    goal_names = [goal["name"] for goal in goals.json()["goals"]]
    assert "sample-kit.outline" not in goal_names
    assert "kit-b.flow" in goal_names
    assert client.post("/api/operations/goal.get", json={"name": "sample-kit.outline"}).status_code == 404
    assert client.post("/api/operations/goal.get", json={"name": "kit-b.flow"}).status_code == 200
    assert client.post("/api/operations/recipe.get", json={"name": "sample-kit.outline"}).status_code == 404
    assert client.post("/api/operations/recipe.get", json={"name": "kit-b.flow"}).status_code == 200

    purposes = load_model_catalog(user.clerk_user_id).purposes
    assert "sample_summary" not in purposes
    assert "kit_b_review" in purposes
    defaults = _defaults(client)
    assert "sample_summary" not in defaults
    assert defaults["kit_b_review"]["source"] == "saved"
    missing_default = client.put(
        "/api/settings/model-defaults/sample_summary", json={"endpoint_id": "mine", "model": "m1"}
    )
    assert missing_default.status_code == 404
    assert _save_default(client, "kit_b_review")["source"] == "saved"

    listed_docs = client.post("/api/operations/plugin_document.list", json={})
    assert listed_docs.status_code == 200, listed_docs.text
    kept = [item for item in listed_docs.json()["documents"] if item["id"] == document_id]
    assert kept and kept[0]["plugin_id"] == "sample-kit"
    document = client.post("/api/operations/plugin_document.get", json={"document_id": document_id})
    assert document.status_code == 200, document.text
    assert (document.json()["plugin_id"], document.json()["data"]) == ("sample-kit", {"front": "Kept"})

    enabled = client.post(
        "/api/operations/plugin.set_enabled", json={"plugin_id": "sample-kit", "enabled": True}
    )
    assert enabled.status_code == 200, enabled.text
    assert enabled.json()["enabled"] is True

    assert client.post("/api/operations/sample-kit.lookup", json={"word": "hi"}).status_code == 200
    assert "sample-kit.lookup" in _tools(client, token)
    assert _call(client, token, "sample-kit.lookup", {"word": "hi"})["structuredContent"] == {
        "word": "hi",
        "length": 2,
    }
    restored_goals = client.post("/api/operations/goal.get", json={}).json()["goals"]
    assert "sample-kit.outline" in [goal["name"] for goal in restored_goals]
    assert client.post("/api/operations/goal.get", json={"name": "sample-kit.outline"}).status_code == 200
    assert client.post("/api/operations/recipe.get", json={"name": "sample-kit.outline"}).status_code == 200
    assert "sample_summary" in load_model_catalog(user.clerk_user_id).purposes
    restored_defaults = _defaults(client)
    assert restored_defaults["sample_summary"]["source"] == "saved"
    assert restored_defaults["kit_b_review"]["source"] == "saved"


def test_disabling_a_plugin_leaves_other_accounts_unchanged(plugin_host: Any, data_tmp_path) -> None:
    stem = data_tmp_path.parent.name
    alice = current_user_for_id(create_user(f"{stem}-a"))
    bob = current_user_for_id(create_user(f"{stem}-b"))
    assert alice is not None and bob is not None
    alice_token = create_personal_token(alice, name="enablement-a", write_tier="auto").token
    bob_token = create_personal_token(bob, name="enablement-b", write_tier="auto").token
    bob_client = _session_client(bob)
    with _session_client(alice) as alice_client:
        disabled = alice_client.post(
            "/api/operations/plugin.set_enabled", json={"plugin_id": "sample-kit", "enabled": False}
        )
        assert disabled.status_code == 200, disabled.text
        assert disabled.json()["enabled"] is False

        blocked = alice_client.post("/api/operations/sample-kit.lookup", json={"word": "hi"})
        assert blocked.status_code == 403
        assert blocked.json()["code"] == "plugin_disabled"
        assert "sample-kit.lookup" not in _tools(alice_client, alice_token)
        hidden_call = _call(alice_client, alice_token, "sample-kit.lookup", {"word": "hi"}, error=403)
        assert hidden_call["code"] == "plugin_disabled"
        alice_goals = alice_client.post("/api/operations/goal.get", json={})
        assert alice_goals.status_code == 200, alice_goals.text
        assert "sample-kit.outline" not in [goal["name"] for goal in alice_goals.json()["goals"]]
        assert "sample_summary" not in load_model_catalog(alice.clerk_user_id).purposes
        alice_listed = alice_client.post("/api/operations/plugin.list", json={})
        assert alice_listed.status_code == 200, alice_listed.text
        alice_views = {item["id"]: item for item in alice_listed.json()["plugins"]}
        assert alice_views["sample-kit"]["enabled"] is False

        lookup = bob_client.post("/api/operations/sample-kit.lookup", json={"word": "hi"})
        assert lookup.status_code == 200, lookup.text
        assert "sample-kit.lookup" in _tools(bob_client, bob_token)
        assert _call(bob_client, bob_token, "sample-kit.lookup", {"word": "hi"})["structuredContent"] == {
            "word": "hi",
            "length": 2,
        }
        bob_goals = bob_client.post("/api/operations/goal.get", json={})
        assert bob_goals.status_code == 200, bob_goals.text
        assert "sample-kit.outline" in [goal["name"] for goal in bob_goals.json()["goals"]]
        assert "sample_summary" in load_model_catalog(bob.clerk_user_id).purposes
        bob_listed = bob_client.post("/api/operations/plugin.list", json={})
        assert bob_listed.status_code == 200, bob_listed.text
        bob_views = {item["id"]: item for item in bob_listed.json()["plugins"]}
        assert bob_views["sample-kit"]["enabled"] is True


def test_repeated_enablement_value_publishes_one_event(plugin_host: Any, user) -> None:
    client = _session_client(user)

    def set_enabled(enabled: bool) -> dict:
        response = client.post(
            "/api/operations/plugin.set_enabled", json={"plugin_id": "sample-kit", "enabled": enabled}
        )
        assert response.status_code == 200, response.text
        return response.json()

    assert set_enabled(True)["enabled"] is True
    assert _event_rows(user.clerk_user_id) == []
    assert set_enabled(False)["enabled"] is False
    assert _event_rows(user.clerk_user_id) == ["plugin.disabled"]
    assert set_enabled(False)["enabled"] is False
    assert _event_rows(user.clerk_user_id) == ["plugin.disabled"]
    assert set_enabled(True)["enabled"] is True
    assert _event_rows(user.clerk_user_id) == ["plugin.disabled", "plugin.enabled"]


def test_only_the_user_manages_plugins(plugin_host: Any, user) -> None:
    plugin_caller = OperationCaller(user, ALL_SCOPES, plugin_id="sample-kit")
    with pytest.raises(OperationError) as denied:
        execute_operation(
            "plugin.set_enabled", {"plugin_id": "sample-kit", "enabled": False}, plugin_caller
        )
    assert (denied.value.status_code, denied.value.code, denied.value.detail) == (
        403,
        "forbidden",
        "Plugins cannot manage plugins",
    )
    assert plugin_registry.enabled(user.clerk_user_id, "sample-kit") is True

    client = _session_client(user)
    unknown = client.post(
        "/api/operations/plugin.set_enabled", json={"plugin_id": "missing-kit", "enabled": False}
    )
    assert unknown.status_code == 404
    assert unknown.json()["code"] == "not_found"
    assert unknown.json()["detail"] == "Plugin not found"


def test_read_only_token_cannot_change_enablement(api: TestClient, user) -> None:
    token = create_personal_token(user, name="read", write_tier="read").token
    assert "plugin.set_enabled" not in _tools(api, token)
    error = _call(
        api,
        token,
        "plugin.set_enabled",
        {"plugin_id": "sample-kit", "enabled": False},
        error=403,
    )
    assert error["code"] == "forbidden"
    assert "read-only" in error["detail"]
    assert plugin_registry.enabled(user.clerk_user_id, "sample-kit") is True


def _imported_names(source: str) -> set[str]:
    tree = ast.parse(source)
    names: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            names.update(alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom) and node.level == 0 and node.module:
            names.add(node.module)
            names.update(f"{node.module}.{alias.name}" for alias in node.names)
    return names


def test_plugin_servers_do_not_import_the_backend() -> None:
    files = sorted((REPO_ROOT / "plugins").glob("*/server/**/*.py"))
    files += sorted((SAMPLE_DIR / "sample-kit" / "server").rglob("*.py"))
    assert files
    offenders = {
        str(path.relative_to(REPO_ROOT)): sorted(
            name for name in _imported_names(path.read_text()) if name == "app" or name.startswith("app.")
        )
        for path in files
    }
    assert {path: names for path, names in offenders.items() if names} == {}


def test_kernel_does_not_import_the_plugin_host_or_sdk() -> None:
    files = sorted((REPO_ROOT / "backend" / "app" / "kernel").rglob("*.py"))
    assert files
    forbidden = ("app.plugin_host", "skiplec_sdk")
    offenders = {
        str(path.relative_to(REPO_ROOT)): sorted(
            name
            for name in _imported_names(path.read_text())
            if any(name == root or name.startswith(root + ".") for root in forbidden)
        )
        for path in files
    }
    assert {path: names for path, names in offenders.items() if names} == {}
