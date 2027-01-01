"""Exercise both protocol eras through the production ASGI routes and token store."""

import base64
import json
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from threading import Event
from unittest.mock import Mock, patch

import httpx
import jsonschema
import pytest
from fastapi.testclient import TestClient
from mcp.shared.inbound import encode_header_value
from mcp_types import CLIENT_CAPABILITIES_META_KEY, CLIENT_INFO_META_KEY, PROTOCOL_VERSION_META_KEY
from PIL import Image
from sqlmodel import Session, select

from app.agent_sessions import store as turns
from app.auth.access_tokens import create_personal_token, issue_run_token, issue_session_token
from app.auth.dependencies import current_user_for_id
from app.core.config import settings
from app.core.db import engine
from app.core.db_models import AccessTokenRow, UsageEvent
from app.document_parsing import execution
from app.document_parsing.task_service import TaskStatus, TaskType, task_manager
from app.gateway.errors import GatewayError
from app.kernel import operations as ops
from app.kernel import validation
from app.kernel.artifact_operations import WorkspaceInput
from app.kernel.artifacts import ReferenceArtifact, get_artifact_store
from app.kernel.checkpoints import CheckpointUnavailable, agent_note_write_undoable, undo_group
from app.kernel.proposals import PendingProposal, apply_proposal, list_proposals, reject_proposal
from app.main import app
from app.mcp_server import replay
from app.mcp_server.resources import URI_TEMPLATE, artifact_uri
from app.mcp_server.server import logger
from app.notes import note_store
from app.persistence import access_tokens as store
from app.shared.path_helper import UniversalFileHandler
from app.shared.s3_service.page_reads import active_page_read
from tests.conftest import create_user
from tests.gateway.conftest import gateway_http  # noqa: F401
from tests.paper_reader.conftest import Learner, translation_payload, upload_paper

TASK = "abc12345"
EDIT = {"task_id": TASK, "content": "新笔记\n", "base_version": 1}
LEGACY = "2025-06-18"
MODERN = "2026-07-28"
CLIENT = {"name": "test", "version": "1"}
FORMATS = jsonschema.FormatChecker(formats=())


@FORMATS.checks("date-time", raises=ValueError)
def _has_offset(value):
    return not isinstance(value, str) or datetime.fromisoformat(value).tzinfo is not None


@pytest.fixture
def user(data_tmp_path):
    username = data_tmp_path.parent.name
    return current_user_for_id(create_user(username))


@pytest.fixture
def workspace(user, data_tmp_path):
    (data_tmp_path / TASK).mkdir()
    note_store.save_note(user.username, TASK, "原文\n", source="import")
    ws = f"users/{user.username}/tasks/{TASK}"
    yield ws
    get_artifact_store().delete_workspaces([ws])


@pytest.fixture
def api():
    with TestClient(app, follow_redirects=False) as client:
        yield client


def personal(user, tier="auto", scopes=None):
    return create_personal_token(user, name="test", write_tier=tier, scopes=scopes).token


def post(api, token, method="tools/list", params=None, *, request_id=1, version=LEGACY, path="/api/mcp", **headers):
    params = dict(params or {})
    headers.update({"Accept": "application/json, text/event-stream", "MCP-Protocol-Version": version})
    if token:
        headers["Authorization"] = f"Bearer {token}"
    if version == MODERN:
        params["_meta"] = {
            PROTOCOL_VERSION_META_KEY: version,
            CLIENT_INFO_META_KEY: CLIENT,
            CLIENT_CAPABILITIES_META_KEY: {},
        }
        headers["Mcp-Method"] = method
        if method in ("tools/call", "resources/read"):
            headers["Mcp-Name"] = encode_header_value(params.get("name") or params["uri"])
    return api.post(
        path, headers=headers, json={"jsonrpc": "2.0", "id": request_id, "method": method, "params": params}
    )


def rpc(*args, **kwargs):
    response = post(*args, **kwargs)
    assert response.status_code == 200 and "result" in response.json(), response.text
    return response.json()["result"]


def call(api, token, name, arguments, *, request_id=1, version=LEGACY, error=None):
    result = rpc(
        api, token, "tools/call", {"name": name, "arguments": arguments}, request_id=request_id, version=version
    )
    block = result["content"][0]
    assert block["type"] == "text"
    body = json.loads(block["text"])
    if error:
        assert result["isError"] and body["status"] == error, body
        return body
    assert not result.get("isError") and result["structuredContent"] == body, body
    return result


def tools(api, token, **kwargs):
    return {item["name"]: item for item in rpc(api, token, "tools/list", **kwargs)["tools"]}


def set_plugin(user, enabled):
    payload = {"plugin_id": "example", "enabled": enabled}
    return ops.execute_operation("plugin.set_enabled", payload, ops.OperationCaller.session(user))


def account_operations(user):
    """Kernel Operations and those of the plugins this account has enabled."""
    listed = ops.execute_operation("plugin.list", {}, ops.OperationCaller.session(user)).plugins
    enabled = {"", *(plugin.id for plugin in listed if plugin.enabled)}
    return [op for op in ops.describe_operations() if op["plugin"] in enabled]


@pytest.mark.parametrize("version", [LEGACY, MODERN])
def test_default_off_plugin_tools_follow_each_account(api, user, version):
    names = {"example.ask", "example.list_questions", "example.suggest_questions"}
    token, query = personal(user), {"note_id": TASK}
    other = personal(current_user_for_id(create_user(f"{user.username}-other")))

    def refused(account):
        assert names.isdisjoint(tools(api, account, version=version))
        for name in names:
            assert call(api, account, name, query, version=version, error=403)["code"] == "plugin_disabled"

    refused(token)
    set_plugin(user, True)
    assert names <= set(tools(api, token, version=version))
    call(api, token, "example.list_questions", query, version=version)
    refused(other)
    set_plugin(user, False)
    refused(token)


@pytest.mark.parametrize("version", [LEGACY, MODERN])
def test_protocol_and_registry(api, user, workspace, version, monkeypatch):
    token = personal(user)
    if version == LEGACY:
        init = rpc(api, token, "initialize", {"protocolVersion": version, "capabilities": {}, "clientInfo": CLIENT})
        assert init["protocolVersion"] == version
    else:
        init = rpc(api, token, "server/discover", version=version)
    assert "source.list" in init["instructions"]
    registry = tools(api, token, version=version)
    catalog = [op for op in account_operations(user) if not op["plugin_only"]]
    assert set(registry) == {op["name"] for op in catalog}
    for op in catalog:
        tool = registry[op["name"]]
        assert tool["inputSchema"]["type"] == "object"
        assert tool["inputSchema"] == op["input_schema"]
        assert tool["outputSchema"] == op["output_schema"]
        assert tool["annotations"] == {
            "readOnlyHint": op["side_effect"] == "read",
            "destructiveHint": op["side_effect"] == "destructive",
            "idempotentHint": op["idempotent"],
            "openWorldHint": False,
        }
        assert tool["_meta"] == {f"skiplec/{key}": op[key] for key in ("scope", "mode", "undo")}

    task = task_manager.create_task(TaskType.NOTE, "model", "test", user.clerk_user_id)
    for name, params in [
        ("artifact.list", {"workspace": workspace}),
        ("job.get", {"job_id": task.id}),
        ("note.propose_edit", EDIT),
    ]:
        result = call(api, token, name, params, version=version)
        jsonschema.validate(result["structuredContent"], registry[name]["outputSchema"], format_checker=FORMATS)

    monkeypatch.setattr(ops, "_registry", ops._registry.copy())

    @ops.operation(
        "test.launch",
        description="Test job",
        input=WorkspaceInput,
        output=ops.JobHandle,
        scope="jobs:run",
        side_effect="write",
        idempotent=False,
        undo="none",
        mode="job",
        resolve=ops.own_account,
    )
    def launch(request, context):
        assert context.write.group_id
        return ops.JobHandle(job_id=task.id, status="queued")

    assert "test.launch" in tools(api, token, version=version)
    started = call(api, token, "test.launch", {"workspace": workspace}, version=version)
    assert started["structuredContent"]["job_id"] == task.id


def test_routes_and_origin(user):
    token = personal(user)
    for path in ("/api/mcp", "/api/mcp/"):
        with TestClient(app, follow_redirects=False) as api:
            assert api.get(path).status_code == 405
            assert post(api, token, path=path, Origin="https://untrusted.invalid").status_code == 403
            origin = settings.ALLOWED_ORIGINS[0]
            response = post(api, token, path=path, Origin=origin, Host="internal")
            assert response.status_code == 200
            assert response.headers["access-control-allow-origin"] == origin
            assert post(api, token, path=path.rstrip("/") + "/extra").status_code == 404


def test_auth_challenges_and_store_failure(api, user, monkeypatch, caplog):
    expired = create_personal_token(user, name="expire", write_tier="read")
    revoked = create_personal_token(user, name="revoke", write_tier="read")
    assert store.revoke(user.clerk_user_id, revoked.record.id)
    with Session(engine) as session:
        session.get(AccessTokenRow, expired.record.id).expires_at = datetime.now(UTC).replace(tzinfo=None)
        session.commit()
    for token in (None, "bogus-secret", "skp_invalid", expired.token, revoked.token):
        response = post(api, token)
        assert response.status_code == 401
        assert response.headers["WWW-Authenticate"].startswith("Bearer ")
        if token:
            assert token not in caplog.text + response.text

    def unavailable(digest):
        raise store.AccessTokenStoreError("private storage failure")

    monkeypatch.setattr(store, "get_by_hash", unavailable)
    response = post(api, expired.token)
    assert response.status_code == 503 and response.headers["Retry-After"] == "1"
    assert "private" not in response.text
    assert expired.token not in caplog.text


def test_scope_tier_and_ownership(api, user, workspace):
    token = personal(user, "read")
    expected = {op["name"] for op in account_operations(user) if op["side_effect"] == "read"}
    assert set(tools(api, token)) == expected
    call(api, token, "artifact.list", {"workspace": "users/other/tasks/another"}, error=404)
    call(api, token, "note.apply_edit", EDIT, error=403)
    call(api, token, "job.start", {"operation": "note.plan_outline", "input": {"task_id": TASK}}, error=403)
    call(api, token, "note.plan_outline", {"task_id": TASK}, error=403)
    write_only = personal(user, scopes=["notes:write"])
    assert "note.plan_outline" not in tools(api, write_only)
    call(api, write_only, "note.plan_outline", {"task_id": TASK}, error=403)
    scoped = personal(user, scopes=["notes:read"])
    assert set(tools(api, scoped)) == {op["name"] for op in ops.describe_operations() if op["scope"] == "notes:read"}
    call(api, scoped, "artifact.list", {"workspace": workspace}, error=403)
    assert rpc(api, scoped, "resources/list")["resources"] == []
    assert rpc(api, personal(user, scopes=["artifacts:read"]), "resources/list")["resources"] == []


def test_mcp_token_rejected_by_operations_route(api, user):
    response = api.post(
        "/api/operations/source.list", json={}, headers={"Authorization": f"Bearer {personal(user)}"}
    )
    assert response.status_code == 401


def test_plugin_only_operations_are_hidden_from_normal_tokens(api, user):
    hidden = {op["name"] for op in ops.describe_operations() if op["plugin_only"]}
    assert {"plugin_document.put", "plugin_document.rewind"} <= hidden
    for token in (personal(user), personal(user, "propose")):
        listed = tools(api, token)
        assert hidden.isdisjoint(listed)
        assert "plugin_document.list" in listed
    call(api, personal(user), "plugin_document.put", {}, error=403)


@pytest.fixture
def session_token(user):
    turn_id = user.username
    turns.start(
        turn_id=turn_id, session_id=turn_id, clerk_user_id=user.clerk_user_id,
        kind="chat", provider="pi", conversation_id=None, request={},
    )

    def issue(*workspaces, **permissions):
        return issue_session_token(
            user, turn_id=turn_id, workspaces=workspaces, ttl=timedelta(minutes=5), **permissions
        ).token

    yield issue
    with turns.transaction() as tx:
        tx.execute("DELETE FROM agent_turns WHERE id = :id", {"id": turn_id})


def test_session_document_selection(api, user, workspace, session_token, data_tmp_path):
    paper = upload_paper(Learner(user.username, user.clerk_user_id).client(), payload=translation_payload())
    paper_ws = f"users/{user.username}/PaperReader/{paper}"
    note = {"kind": "html_note", "task_id": TASK, "file_name": "note.md"}
    paper_scope = {**note, "kind": "paper_reader", "task_id": paper}
    second = {**note, "task_id": "def67890"}
    (data_tmp_path / second["task_id"]).mkdir()
    note_store.save_note(user.username, second["task_id"], "第二篇", source="import")
    second_ws = f"users/{user.username}/tasks/{second['task_id']}"
    for scope in (note, second):
        task_manager.create_task(TaskType.NOTE, "model", "test", user.clerk_user_id, short_id=scope["task_id"])
    try:
        token = session_token(workspace)
        name = "source.document_context"
        result = call(api, token, name, {"resource_scope": note})
        assert "原文" in result["structuredContent"]["content"]
        for scope in (second, paper_scope):
            call(api, token, name, {"resource_scope": scope}, error=403)
        call(api, token, "source.list", {}, error=403)
        call(api, token, "artifact.list", {"workspace": workspace}, error=403)
        call(api, token, "note.apply_edit", EDIT, error=403)
        multi = session_token(workspace, second_ws)
        for scope, expected in ((note, "原文"), (second, "第二篇")):
            result = call(api, multi, name, {"resource_scope": scope})
            assert expected in result["structuredContent"]["content"]
        call(api, multi, name, {"resource_scope": paper_scope}, error=403)
        paper_token = session_token(paper_ws)
        result = call(api, paper_token, name, {"resource_scope": paper_scope})
        assert "First paragraph." in result["structuredContent"]["content"]
        call(api, paper_token, "source.transcript", {"resource_scope": paper_scope}, error=403)
        assert turns.settle(user.username, "stopped", {}, by="user")
        assert post(api, token).status_code == post(api, multi).status_code == 401
    finally:
        get_artifact_store().delete_workspaces([second_ws])


def test_session_resource_pages_and_write_tier(api, workspace, session_token, monkeypatch):
    monkeypatch.setattr("app.mcp_server.resources._PAGE_SIZE", 1)
    second = workspace + "-second"
    store = get_artifact_store()
    store.put_text(second, "note.final", "note", "第二篇", status="accepted")
    try:
        scopes = ["artifacts:read", "notes:write"]
        token = session_token(second, workspace + "-empty", workspace, scopes=scopes)
        first = rpc(api, token, "resources/list")
        last = rpc(api, token, "resources/list", {"cursor": first["nextCursor"]})
        assert not last.get("nextCursor")
        assert [item["uri"] for page in (first, last) for item in page["resources"]] == [
            artifact_uri(ws, "note.final", "note") for ws in (workspace, second)
        ]
        foreign = artifact_uri(f"users/other/tasks/{TASK}", "note.final", "note")
        single = session_token(workspace, scopes=["artifacts:read"])
        assert post(api, single, "resources/read", {"uri": foreign}).json()["error"]["data"]["status"] == 403
        call(api, token, "note.apply_edit", EDIT, error=403)
        writer = session_token(workspace, scopes=scopes, write_tier="auto")
        call(api, writer, "note.apply_edit", EDIT)
        assert store.head(workspace, "note.final", "note").version == 2
    finally:
        store.delete_workspaces([second])


def test_run_document_context_paper(api, user):
    paper = upload_paper(Learner(user.username, user.clerk_user_id).client(), payload=translation_payload())
    task = task_manager.create_task(TaskType.NOTE, "model", "test", user.clerk_user_id, short_id=paper)
    execution.start_run("lambda", task.id)
    workspace = f"users/{user.username}/PaperReader/{paper}"
    token = issue_run_token(user, workspace=workspace, run_id=task.id, ttl=timedelta(hours=1)).token
    scope = {"kind": "paper_reader", "task_id": paper, "file_name": "note.md"}
    for name in ("source.video_frames", "source.transcript"):
        call(api, token, name, {"resource_scope": scope}, error=403)
    call(api, token, "source.document_context", {"resource_scope": {**scope, "kind": "html_note"}}, error=403)
    result = call(api, token, "source.document_context", {"resource_scope": scope})
    assert "First paragraph." in result["structuredContent"]["content"]


def test_source_images(api, user, data_tmp_path):
    name = "source.page_images"
    task_manager.create_task(TaskType.NOTE, "model", "test", user.clerk_user_id, short_id=TASK)
    directory = data_tmp_path / TASK / "slides_img"
    directory.mkdir(parents=True)
    (directory / "all_pages.json").write_text(json.dumps({"ab1234c5_001": {"detailed_markdown": "Diagram"}}))
    Image.new("RGB", (8, 8)).save(directory / "page_001.png")
    token = personal(user, "read")
    scope = {"kind": "html_note", "task_id": TASK, "file_name": "note.md", "current_time": 0}
    arguments = {"resource_scope": scope, "pages": [1]}
    original = ops.execute_operation(name, arguments, ops.OperationCaller.session(user))
    assert [image.label for image in original.images] == ["p.1"]
    result = call(api, token, name, arguments)
    assert [block["type"] for block in result["content"]] == ["text", "text", "image"]
    _, caption, image = result["content"]
    assert caption["text"] == "p.1"
    assert image["mimeType"] == "image/jpeg"
    assert image["data"] == original.images[0].data
    assert result["structuredContent"]["images"] == []
    assert image["data"] not in json.dumps(result["structuredContent"])
    assert all(image["data"] not in block["text"] for block in result["content"] if block["type"] == "text")
    jsonschema.validate(result["structuredContent"], tools(api, token)[name]["outputSchema"])


def test_workspace_token_expiry_and_accepted_writes(api, user, workspace, monkeypatch):
    task = task_manager.create_task(TaskType.NOTE, "model", "test", user.clerk_user_id)
    execution.start_run("lambda", task.id)
    token = issue_run_token(user, workspace=workspace, run_id=task.id, ttl=timedelta(hours=1)).token
    listing = rpc(api, token, "resources/list")
    assert [item["uri"] for item in listing["resources"]] == [artifact_uri(workspace, "note.final", "note")]
    call(api, token, "artifact.list", {"workspace": workspace + "-other"}, error=403)
    foreign = artifact_uri(workspace + "-other", "note.final", "note")
    assert post(api, token, "resources/read", {"uri": foreign}).json()["error"]["data"]["status"] == 403

    monkeypatch.setattr(ops, "_registry", ops._registry.copy())

    @ops.operation(
        "test.accept",
        description="Save an accepted artifact",
        input=WorkspaceInput,
        output=WorkspaceInput,
        scope="artifacts:write",
        side_effect="write",
        idempotent=False,
        undo="head",
        mode="sync",
        resolve=ops.own_account,
    )
    def accept(request, context):
        get_artifact_store().put_text(request.workspace, "note.final", "note", "forbidden", status="accepted")
        return request

    assert "test.accept" in tools(api, token)
    call(api, token, "test.accept", {"workspace": workspace}, error=403)
    assert get_artifact_store().head(workspace, "note.final", "note").version == 1
    task_manager.update_task_status(task.id, TaskStatus.COMPLETED)
    assert post(api, token).status_code == 401


def test_proposed_write_requires_user_confirmation(api, user, workspace):
    token = personal(user, "propose")
    catalog = tools(api, token)
    schema = PendingProposal.model_json_schema()
    for name in ("note.apply_edit", "job.start", "note.plan_outline"):
        assert catalog[name]["outputSchema"] == schema
    result = call(api, token, "note.apply_edit", EDIT)
    pending = result["structuredContent"]
    jsonschema.validate(pending, schema)
    assert pending["status"] == "pending"
    proposal_id = pending["proposal_id"]
    assert call(api, token, "proposal.get", {"proposal_id": proposal_id})["structuredContent"]["status"] == "pending"
    response = api.post(f"/api/proposals/{proposal_id}/apply", headers={"Authorization": f"Bearer {token}"})
    assert response.status_code == 401
    assert [item.id for item in list_proposals(user, "pending")] == [proposal_id]
    assert get_artifact_store().head(workspace, "note.final", "note").version == 1

    # A decided proposal can no longer be deduplicated by the pending proposal lookup.
    reject_proposal(user, proposal_id)
    assert call(api, token, "note.apply_edit", EDIT) == result
    assert list_proposals(user, "pending") == []


NOTE = {"kind": "note.final", "key": "note"}
CANDIDATE = "# Introduction\n\nThis is a new paragraph."


def _submission(workspace):
    head = get_artifact_store().head(workspace, **NOTE)
    payload = {"workspace": workspace, **NOTE, "content": CANDIDATE, "base_version": 0}
    if head:
        payload.update(base_version=head.version, base_sha256=head.content_ref["sha256"])
    return payload


def test_submit_proposal_rechecks_the_reviewed_base(api, user, workspace):
    token = personal(user, "propose")
    artifacts = get_artifact_store()
    before = artifacts.history(workspace, **NOTE)
    payload = _submission(workspace)
    pending = call(api, token, "artifact.submit", payload)["structuredContent"]
    assert pending["status"] == "pending"
    assert "-原文" in pending["diff"] and "+# Introduction" in pending["diff"]
    proposal, = list_proposals(user, "pending")
    assert proposal.target_title == "note" and proposal.input == payload
    assert artifacts.history(workspace, **NOTE) == before

    ops.execute_operation("note.apply_edit", EDIT, ops.OperationCaller.session(user))
    decision = apply_proposal(user, pending["proposal_id"])
    assert decision.status == "failed" and "changed" in decision.error
    assert artifacts.read_text(artifacts.head(workspace, **NOTE)) == EDIT["content"]

    fresh = call(api, token, "artifact.submit", _submission(workspace))["structuredContent"]
    decision = apply_proposal(user, fresh["proposal_id"])
    head = artifacts.head(workspace, **NOTE)
    assert decision.status == "applied" and decision.result["artifact"]["id"] == head.id
    assert artifacts.read_text(head) == CANDIDATE


def test_run_submit_preserves_baseline_and_replays_once(api, user, workspace):
    task = task_manager.create_task(TaskType.NOTE, "model", "test", user.clerk_user_id)
    execution.start_run("lambda", task.id)
    token = issue_run_token(user, workspace=workspace, run_id=task.id, ttl=timedelta(hours=1)).token
    artifacts = get_artifact_store()
    # A note saved before artifact history existed gets its baseline from the first submission.
    artifacts.delete_workspaces([workspace])
    conflict = call(api, token, "artifact.submit", _submission(workspace), error=409)
    assert conflict["details"]["server_version"] == 1
    original = artifacts.head(workspace, **NOTE)
    assert artifacts.read_text(original) == "原文\n"
    payload = _submission(workspace)
    call(api, token, "artifact.submit", {**payload, "content": ""}, error=422)
    assert artifacts.head(workspace, **NOTE) == original
    result = call(api, token, "artifact.submit", payload)
    assert call(api, token, "artifact.submit", payload) == result
    head = artifacts.head(workspace, **NOTE)
    assert result["structuredContent"]["artifact"]["id"] == head.id
    assert artifacts.read_text(head) == CANDIDATE
    assert len(artifacts.history(workspace, **NOTE)) == 3
    undo_group(result["structuredContent"]["checkpoint_group_id"], workspace=workspace)
    assert artifacts.read_text(artifacts.head(workspace, **NOTE)) == "原文\n"


def test_personal_submit_creates_a_linked_note_that_undo_cannot_delete(api, user, workspace, data_tmp_path):
    artifacts = get_artifact_store()
    token = personal(user)
    artifacts.delete_workspaces([workspace])
    assert UniversalFileHandler.remove(str(data_tmp_path / TASK / "note.md"), strict=True)
    (data_tmp_path / TASK / "source.pdf").write_bytes(b"material")
    payload = _submission(workspace)
    call(api, token, "artifact.submit", {**payload, "content": ""}, error=422)
    result = call(api, token, "artifact.submit", payload)
    data = result["structuredContent"]
    link, = result["content"][1:]
    assert link["type"] == "resource_link"
    assert link["uri"] == artifact_uri(workspace, "note.final", "note", data["artifact"]["version"])
    writes = artifacts.list_agent_note_writes(user.username, datetime.now(UTC) - timedelta(minutes=1))
    write, = writes
    assert write.group_id == data["checkpoint_group_id"]
    assert agent_note_write_undoable(artifacts, write) is False
    with pytest.raises(CheckpointUnavailable):
        undo_group(write.group_id, workspace=workspace)


def test_submit_and_score_respect_tiers_and_replay(api, user, workspace, monkeypatch):
    scorer = Mock(return_value={"status": "scored"})
    monkeypatch.setitem(validation._scorers, "note.final", scorer)
    score = {"workspace": workspace, **NOTE, "model": "judge"}
    reader = personal(user, "read")
    call(api, reader, "artifact.submit", _submission(workspace), error=403)
    call(api, reader, "artifact.score", score, error=403)
    call(api, personal(user, "propose", ["jobs:run"]), "artifact.score", score, error=403)
    assert list_proposals(user) == []
    proposal = call(api, personal(user, "propose"), "artifact.score", score)["structuredContent"]
    assert proposal["status"] == "pending"
    scorer.assert_not_called()
    token = personal(user)
    result = call(api, token, "artifact.score", score)
    assert result["structuredContent"]["quality"] == scorer.return_value
    assert call(api, token, "artifact.score", score) == result
    scorer.assert_called_once()
    assert apply_proposal(user, proposal["proposal_id"]).status == "applied"
    assert scorer.call_count == 2


def test_checkpoint_link_and_version_conflict(api, user, workspace, caplog, monkeypatch):
    monkeypatch.setattr(logger, "propagate", True)
    token = personal(user)
    result = call(api, token, "note.apply_edit", EDIT)
    (link,) = result["content"][1:]
    assert link["type"] == "resource_link" and link["uri"] == artifact_uri(workspace, "note.final", "note", 2)
    (text,) = rpc(api, token, "resources/read", {"uri": link["uri"]})["contents"]
    assert text["text"] == EDIT["content"]
    assert call(api, token, "note.apply_edit", EDIT) == result
    error = call(api, token, "note.apply_edit", EDIT, request_id=2, error=409)
    assert error["code"] == "conflict" and error["details"]["server_version"] == 2
    assert "MCP tool=note.apply_edit token_id=" in caplog.text
    assert token not in caplog.text and "新笔记" not in caplog.text


def test_tool_errors(api, user, workspace, monkeypatch, caplog):
    token = personal(user)
    assert call(api, token, "missing.tool", {}, error=404)["code"] == "unknown_operation"
    assert call(api, token, "artifact.get", {}, error=422)["details"]
    operation = ops._registry["artifact.list"]

    def fail(request, context):
        raise GatewayError("Unavailable upstream", status_code=502)

    monkeypatch.setitem(ops._registry, operation.name, replace(operation, handler=fail))
    error = call(api, token, operation.name, {"workspace": workspace}, error=502)
    assert error == {"code": "gateway_error", "status": 502, "detail": "Unavailable upstream"}

    def unexpected(request, context):
        raise RuntimeError("private database diagnostic")

    monkeypatch.setitem(ops._registry, operation.name, replace(operation, handler=unexpected))
    error = call(api, token, operation.name, {"workspace": workspace}, error=500)
    assert error == {"code": "internal_error", "status": 500, "detail": "Internal error"}
    assert token not in caplog.text


def test_storage_fault_overrides_missing_content(api, user, workspace, monkeypatch):
    def failed_read(*args, **kwargs):
        active_page_read().fault = OSError("private storage diagnostic")
        return None

    monkeypatch.setattr(type(get_artifact_store()), "read_text", failed_read)
    token = personal(user)
    error = call(api, token, "artifact.get", {"workspace": workspace, "kind": "note.final", "key": "note"}, error=503)
    assert error["code"] == "unavailable" and error["retry_after"] == "1"
    uri = artifact_uri(workspace, "note.final", "note")
    response = post(api, token, "resources/read", {"uri": uri})
    assert response.json()["error"]["data"]["status"] == 503
    assert "private" not in response.text


def test_resource_discovery_pagination(api, user, workspace, monkeypatch):
    notes = [
        {"task_id": TASK if i == 0 else f"task{i}", "title": f"标题 {i}", "course_id": None, "materials": []}
        for i in range(101)
    ]
    monkeypatch.setattr(
        "app.notes.source_materials.materials_library",
        lambda user: {
            "courses": [
                {"name": None, "id": None, "notes": notes[:50]},
                {"name": "two", "id": "2", "notes": notes[50:]},
            ]
        },
    )
    token = personal(user)
    (template,) = rpc(api, token, "resources/templates/list")["resourceTemplates"]
    assert template["uriTemplate"] == URI_TEMPLATE
    first = rpc(api, token, "resources/list")
    assert len(first["resources"]) == 100
    note = first["resources"][0]
    assert note["title"] == "标题 0"
    assert note["uri"] == f"skiplec://artifacts/users%2F{user.username}%2Ftasks%2F{TASK}/note.final/note/head"
    assert rpc(api, token, "resources/read", {"uri": note["uri"]})["contents"][0]["text"] == "原文\n"
    last = rpc(api, token, "resources/list", {"cursor": first["nextCursor"]})
    assert [item["title"] for item in last["resources"]] == ["标题 100"] and not last.get("nextCursor")
    assert post(api, token, "resources/list", {"cursor": "-1"}).json()["error"]["code"] == -32602


def test_image_json_and_large_resources(api, user, workspace):
    token = personal(user)
    artifacts = get_artifact_store()
    image = b"\x89PNG\r\n\x1a\n"
    encoded = base64.b64encode(image).decode()
    key = "图/一 #?%"
    artifacts.put_bytes(workspace, "slides.pages", key, image, media_type="image/png")
    result = call(api, token, "artifact.get", {"workspace": workspace, "kind": "slides.pages", "key": key})
    text, picture, link = result["content"]
    assert picture == {"type": "image", "data": encoded, "mimeType": "image/png"}
    assert result["structuredContent"]["content"] is None and result["structuredContent"]["content_omitted"]
    assert encoded not in text["text"] + json.dumps(result["structuredContent"])
    assert link["uri"].endswith("/slides.pages/%E5%9B%BE%2F%E4%B8%80%20%23%3F%25/1")
    (blob,) = rpc(api, token, "resources/read", {"uri": link["uri"]}, version=MODERN)["contents"]
    assert blob["mimeType"] == "image/png" and blob["blob"] == encoded
    artifacts.put_json(workspace, "note.outline", "data", {"title": "标题"})
    uri = artifact_uri(workspace, "note.outline", "data")
    (content,) = rpc(api, token, "resources/read", {"uri": uri})["contents"]
    assert json.loads(content["text"]) == {"title": "标题"} and "json" in content["mimeType"]
    ref = ReferenceArtifact("source.recording", "lecture", "video.mp4", size=6_000_000)
    artifacts.put_references(workspace, [ref])
    uri = artifact_uri(workspace, ref.kind, ref.key)
    error = post(api, token, "resources/read", {"uri": uri}).json()["error"]
    assert "6000000" in error["message"] and "5 MiB" in error["message"]


def test_embedded_pdf(api, user, workspace):
    pdf = b"%PDF-1.4\n%\xff\xfe\n%%EOF"
    args = {"workspace": workspace, "kind": "source.paper", "key": "paper.pdf"}
    get_artifact_store().put_bytes(workspace, args["kind"], args["key"], pdf, media_type="application/pdf")
    result = call(api, personal(user), "artifact.get", args)
    text, embedded, link = result["content"]
    assert embedded["type"] == "resource"
    resource = embedded["resource"]
    assert resource["uri"] == link["uri"] == artifact_uri(**args, version=1)
    assert resource["mimeType"] == "application/pdf"
    assert base64.b64decode(resource["blob"], validate=True) == pdf
    assert result["structuredContent"]["content"] is None and result["structuredContent"]["content_omitted"]
    assert resource["blob"] not in text["text"]


def test_invalid_or_foreign_resource(api, user, workspace):
    token = personal(user)
    for uri in (
        "file:///tmp/test",
        "skiplec://artifacts/w/k/a/0",
        "skiplec://artifacts/w/k/%ZZ/head",
        "skiplec://artifacts/w/k/%FF/head",
        artifact_uri(workspace, "k", "a") + "?v=1",
    ):
        assert post(api, token, "resources/read", {"uri": uri}).json()["error"]["code"] == -32602
    uri = artifact_uri("users/other/tasks/note", "note.final", "note")
    assert post(api, token, "resources/read", {"uri": uri}).json()["error"]["code"] == -32002


def test_replay_knowledge_create(api, user):
    version = MODERN
    token = personal(user)
    tool = "knowledge.create"
    args = {"term": "Gradient descent", "kind": "procedure"}
    first = call(api, token, tool, args, version=version)
    assert first["structuredContent"]["created"]
    assert call(api, token, tool, dict(reversed(args.items())), version=version) == first
    assert call(api, token, "knowledge.list", {})["structuredContent"]["total"] == 1
    assert not call(api, token, tool, args, request_id="1", version=version)["structuredContent"]["created"]
    assert not call(api, personal(user), tool, args, version=version)["structuredContent"]["created"]
    other = call(api, token, tool, {**args, "term": "Backpropagation"}, version=version)
    assert other["structuredContent"]["point"]["term"] == "Backpropagation"
    assert call(api, token, "knowledge.list", {})["structuredContent"]["total"] == 2


@pytest.fixture
def retranslate(api, user):
    token = personal(user)
    paper = upload_paper(Learner(user.username, user.clerk_user_id).client(), payload=translation_payload())
    tool = "paper.translate_blocks"
    args = {"task_id": paper, "file_name": "paper.md", "model": "gpt-4o-mini", "block_ids": ["p0-b1"]}
    generate = "app.llm.gpt_handler.gpt_handler.generate_response"
    with patch(generate, return_value={"choices": [{"message": {"content": "第一段译文"}}]}):
        call(api, token, tool, args)
    args["retranslate"] = True

    def run(**kwargs):
        return call(api, token, tool, args, **kwargs)

    return run


@pytest.fixture
def model(gateway_http, configured_platform_provider, monkeypatch):  # noqa: F811
    monkeypatch.setattr("app.gateway.endpoints.validate_provider_base_url", lambda base_url, **_: base_url)
    handler = Mock(return_value=model_reply())
    gateway_http["handler"] = handler
    return handler


def model_reply(finish_reason="stop"):
    return httpx.Response(
        200,
        json={
            "choices": [{"message": {"content": "第一段新译文"}, "finish_reason": finish_reason}],
            "usage": {"prompt_tokens": 1000, "completion_tokens": 100, "total_tokens": 1100},
        },
    )


def usage_events(user):
    with Session(engine) as session:
        return session.exec(select(UsageEvent).where(UsageEvent.clerk_user_id == user.clerk_user_id)).all()


def test_replay_retranslation_calls_model_once(retranslate, model):
    first = retranslate()
    assert first["structuredContent"]["translations"] == {"p0-b1": "第一段新译文"}
    assert retranslate() == first
    model.assert_called_once()


def test_replay_metered_failure(retranslate, model, user):
    model.side_effect = [model_reply("length"), model_reply("length")]
    failure = retranslate(error=502)
    assert "truncated" in str(failure["detail"])
    assert retranslate(error=502) == failure
    events = usage_events(user)
    assert model.call_count == len(events) == 1
    assert events[0].quantity > 0
    assert retranslate(request_id=2, error=502) == failure
    assert model.call_count == len(usage_events(user)) == 2


def test_replay_unmetered_failure(retranslate, model, user):
    model.side_effect = [httpx.Response(503, json={"error": {"message": "upstream down"}}), model_reply()]
    assert retranslate(error=502)["detail"] == "Upstream returned HTTP 503"
    assert all(event.quantity == 0 for event in usage_events(user))
    assert retranslate()["structuredContent"]["translations"] == {"p0-b1": "第一段新译文"}
    assert model.call_count == 2


def test_replay_result_save_failure(api, user, retranslate, model, monkeypatch, caplog):
    monkeypatch.setattr(replay.logger, "propagate", True)
    write = replay.UniversalFileHandler.write_file
    attempts = 0

    def fail_second_write(path, *args, **kwargs):
        nonlocal attempts
        if "/.mcp_requests/" in path:
            attempts += 1
            if attempts == 2:
                return False
        return write(path, *args, **kwargs)

    with patch.object(replay.UniversalFileHandler, "write_file", side_effect=fail_second_write):
        assert retranslate()["structuredContent"]["translations"] == {"p0-b1": "第一段新译文"}
    error = retranslate(error=409)
    assert error["code"] == "result_unknown" and "retry_after" not in error
    assert "new request ID" in error["detail"]
    assert "Could not finalize MCP request" in caplog.text
    model.assert_called_once()


def test_concurrent_replay_waits_for_first_write(api, user, monkeypatch):
    token = personal(user)
    entered, second_waiting = Event(), Event()
    original_lock = replay.held_lock
    op = ops._registry["knowledge.create"]

    def lock(*args, **kwargs):
        if entered.is_set():
            second_waiting.set()
        return original_lock(*args, **kwargs)

    def create(request, context):
        entered.set()
        assert second_waiting.wait(10)
        return op.handler(request, context)

    monkeypatch.setattr(replay, "held_lock", lock)
    monkeypatch.setitem(ops._registry, op.name, replace(op, handler=create))
    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(call, api, token, op.name, {"term": "TLB"})
        assert entered.wait(10)
        second = pool.submit(call, api, token, op.name, {"term": "TLB"})
        assert first.result() == second.result()
        assert first.result()["structuredContent"]["created"]


def test_retryable_failure_allows_new_attempt(api, user):
    token = personal(user)
    failure = ops.conflict("Paper parsing is already in progress")
    with patch.object(ops, "execute_operation", side_effect=failure):
        call(api, token, "knowledge.create", {"term": "TLB"}, error=409)
    assert call(api, token, "knowledge.create", {"term": "TLB"})["structuredContent"]["created"]


def test_replay_expiration_and_cleanup(api, user, monkeypatch):
    token = personal(user)
    args = {"term": "TLB"}
    now = replay.time()
    monkeypatch.setattr(replay, "time", lambda: now)
    directory = replay.get_user_app_path(user.username, ".mcp_requests")
    first = call(api, token, "knowledge.create", args)
    call(api, token, "knowledge.create", {"term": "Cache"})
    assert len(replay.UniversalFileHandler.list_tree(directory)) == 2
    now += 599
    assert call(api, token, "knowledge.create", args) == first
    now += 60
    assert not call(api, token, "knowledge.create", args)["structuredContent"]["created"]
    assert len(replay.UniversalFileHandler.list_tree(directory)) == 1


def test_replay_claim_failure_skips_the_call(api, user):
    token = personal(user)
    with patch.object(replay.UniversalFileHandler, "write_file", return_value=False) as write, patch.object(
        ops, "execute_operation", wraps=ops.execute_operation
    ) as execute:
        error = call(api, token, "knowledge.create", {"term": "TLB"}, error=503)
        assert error["code"] == "unavailable" and error["retry_after"] == "1"
        execute.assert_not_called()
        assert write.call_args.kwargs["require_s3_sync"]


def test_link_workspace_precedence_scope_and_limit(api, user, workspace, monkeypatch):
    monkeypatch.setattr(ops, "_registry", ops._registry.copy())

    class References(ops.OperationInput):
        items: list[dict]

    @ops.operation(
        "test.references",
        description="References",
        input=WorkspaceInput,
        output=References,
        scope="notes:read",
        side_effect="read",
        idempotent=True,
        undo="none",
        mode="sync",
        resolve=ops.own_account,
    )
    def references(request, context):
        ref = {"kind": "note.final", "key": "note", "version": 1}
        return References(
            items=[
                ref,
                ref,
                {**ref, "workspace": "users/other/tasks/foreign"},
                {"workspace": workspace + "-outer", "items": [ref, {**ref, "workspace": workspace + "-inner"}]},
                *[{**ref, "version": i} for i in range(2, 110)],
            ]
        )

    result = call(api, personal(user), "test.references", {"workspace": workspace})
    links = [item["uri"] for item in result["content"][1:]]
    assert len(links) == len(set(links)) == 100
    assert links[:3] == [
        artifact_uri(workspace + suffix, "note.final", "note", 1) for suffix in ("", "-outer", "-inner")
    ]
    limited = personal(user, scopes=["notes:read"])
    assert len(call(api, limited, "test.references", {"workspace": workspace})["content"]) == 1


def test_link_lookup_failure_preserves_completed_write(api, user, workspace, monkeypatch):
    def unavailable(self, group_id):
        raise RuntimeError("checkpoint lookup failure")

    monkeypatch.setattr(type(get_artifact_store()), "list_checkpoints_by_group", unavailable)
    result = call(api, personal(user), "note.apply_edit", EDIT)
    assert result["structuredContent"]["version"] == 2
    assert get_artifact_store().head(workspace, "note.final", "note").version == 2
