"""Registration, authorization, checkpoint grouping and job dispatch in the kernel."""

from __future__ import annotations

import ast
import json
import shutil
from collections.abc import Callable
from dataclasses import replace
from importlib.util import resolve_name
from pathlib import Path
from unittest.mock import Mock
from uuid import uuid4

import pytest
from fastapi import HTTPException
from pydantic import BaseModel, Field

from app.auth.dependencies import CurrentUser
from app.core.config import settings
from app.core.db import engine
from app.document_parsing import execution, job_operations
from app.document_parsing.task_service import TaskType
from app.kernel import checkpoint_operations, operations
from app.kernel.artifacts import (
    OpContext,
    current_write_context,
    get_artifact_store,
    resolve_op_context,
    workspace_for_task_folder,
    write_context,
)
from app.kernel.checkpoints import undo_group
from app.kernel.operations import (
    JobHandle,
    Operation,
    OperationCall,
    OperationCaller,
    OperationDeclarationError,
    OperationError,
    OperationInput,
    conflict,
    describe_operations,
    execute_operation,
    operation,
    operation_workspace,
    own_account,
    start_job,
    workspace_locator,
)
from app.notes import edit_operations
from app.notes.note_rewind import register_builtin_rewind_hooks
from app.persistence.locking import NamedLockTimeout
from app.shared.path_helper import StorageReadError, StorageWriteError, get_app_dir
from app.shared.s3_service import S3Service
from app.shared.storage_utils import use_object_storage


class Request(OperationInput):
    value: int = Field(gt=0)


class Result(BaseModel):
    value: int


class InvalidSchema(OperationInput):
    callback: Callable


async def async_handler(request, call):
    return Result(value=request.value)


def echo(request, call):
    return Result(value=request.value)


CALLER = OperationCaller.session(CurrentUser(clerk_user_id="clerk_alice", username="alice", role="user"))
READ = dict(
    name="sample.read",
    description="Read a value",
    input=Request,
    output=Result,
    scope="sample:read",
    side_effect="read",
    idempotent=True,
    undo="none",
    mode="sync",
    resolve=own_account,
)
WRITE = dict(READ, name="sample.write", scope="sample:write", side_effect="write", undo="head")


@pytest.fixture(autouse=True)
def isolated_registry(monkeypatch):
    registered = operations._registry
    monkeypatch.setattr(operations, "_registry", {})
    return registered


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("name", "single"),
        ("name", "sample.Upper"),
        ("name", "sample.bad2"),
        ("name", "sample._foo"),
        ("description", "  "),
        ("input", Result),
        ("input", None),
        ("output", str),
        ("output", None),
        ("input", InvalidSchema),
        ("output", InvalidSchema),
        ("scope", "sample"),
        ("scope", "sample:read_more"),
        ("side_effect", "update"),
        ("idempotent", 1),
        ("undo", "unknown"),
        ("undo", "head"),
        ("mode", "delayed"),
        ("mode", "job"),
        ("resolve", None),
        ("resolve", async_handler),
        ("handler", None),
        ("handler", async_handler),
    ],
)
def test_bad_declaration_names_operation(field, value):
    fields = {**READ, "handler": echo, field: value}
    with pytest.raises(OperationDeclarationError) as error:
        Operation(**fields)
    assert fields["name"] in str(error.value)


def test_registration_requires_every_field_and_rejects_duplicates():
    with pytest.raises(TypeError, match="undo"):
        operation(**{key: value for key, value in READ.items() if key != "undo"})
    assert operation(**READ)(echo) is echo
    with pytest.raises(OperationDeclarationError, match="sample.read"):
        operation(**READ)(echo)


def test_descriptions_include_both_schemas_in_name_order():
    operation(**WRITE)(echo)
    operation(**READ)(echo)
    assert describe_operations() == [
        {
            **{
                key: fields[key]
                for key in ("name", "description", "scope", "side_effect", "idempotent", "undo", "mode")
            },
            "plugin_only": False,
            "plugin": "",
            "input_schema": Request.model_json_schema(),
            "output_schema": Result.model_json_schema(),
        }
        for fields in (READ, WRITE)
    ]
    assert describe_operations()[0]["input_schema"]["additionalProperties"] is False


def test_scope_precedes_validation_and_ownership_precedes_handler():
    resolve = Mock(return_value=None)
    handler = Mock()
    operation(**dict(READ, resolve=resolve))(handler)
    with pytest.raises(OperationError) as denied:
        execute_operation("sample.read", {}, replace(CALLER, scopes=frozenset({"other:read"})))
    assert (denied.value.code, denied.value.status_code) == ("forbidden", 403)
    with pytest.raises(OperationError) as invalid:
        execute_operation("sample.read", {"value": 0, "extra": True}, CALLER)
    assert (invalid.value.code, invalid.value.status_code) == ("invalid_input", 422)
    assert {item["type"] for item in invalid.value.details} == {"extra_forbidden", "greater_than"}
    assert all("url" not in item and "ctx" not in item for item in invalid.value.details)
    resolve.assert_not_called()
    request = Request(value=1)
    with pytest.raises(OperationError) as missing:
        execute_operation("sample.read", request, CALLER)
    assert (missing.value.code, missing.value.status_code) == ("not_found", 404)
    assert resolve.call_args.args[0] is request
    handler.assert_not_called()


@pytest.mark.parametrize(
    ("status", "code"),
    [
        (400, "invalid_input"),
        (422, "invalid_input"),
        (403, "forbidden"),
        (404, "not_found"),
        (409, "conflict"),
        (503, "unavailable"),
        (502, "failed"),
    ],
)
def test_resolver_preserves_http_details_and_headers(status, code):
    exc = HTTPException(status, {"reason": "rejected"}, headers={"X-Reason": "test"})
    operation(**dict(READ, resolve=Mock(side_effect=exc)))(echo)
    with pytest.raises(OperationError) as error:
        execute_operation("sample.read", {"value": 1}, CALLER)
    assert (error.value.status_code, error.value.code) == (status, code)
    assert error.value.detail == exc.detail and error.value.headers == exc.headers
    assert error.value.__cause__ is exc


@pytest.mark.parametrize("exc", [NamedLockTimeout("lock"), StorageReadError("read"), StorageWriteError("write")])
def test_unavailable_handler_restores_context(exc):
    operation(**WRITE)(Mock(side_effect=exc))
    with pytest.raises(OperationError) as error:
        execute_operation("sample.write", {"value": 1}, CALLER)
    assert (error.value.status_code, error.value.code) == (503, "unavailable")
    assert error.value.__cause__ is exc
    if isinstance(exc, NamedLockTimeout):
        assert error.value.headers == {"Retry-After": "1"}
        assert error.value.detail == "Another operation is in progress for this artifact; retry shortly"
    else:
        assert error.value.detail == str(exc)
    assert current_write_context() is None


@pytest.mark.parametrize("exc", [conflict("stale"), RuntimeError("internal")])
def test_explicit_and_unexpected_errors_pass_through(exc):
    operation(**READ)(Mock(side_effect=exc))
    with pytest.raises(type(exc)) as error:
        execute_operation("sample.read", {"value": 1}, CALLER)
    assert error.value is exc


def test_invalid_output_is_a_handler_error():
    operation(**READ)(Mock(return_value={"value": 1}))
    with pytest.raises(TypeError, match="Result"):
        execute_operation("sample.read", {"value": 1}, CALLER)


def test_read_only_caller_never_resolves_writes_or_starts_jobs(isolated_registry):
    caller = replace(CALLER, write_tier="read")
    resolve, handler = Mock(), Mock()
    operation(**READ)(echo)
    operation(**dict(WRITE, resolve=resolve))(handler)
    operations._registry["job.start"] = replace(isolated_registry["job.start"], resolve=resolve, handler=handler)
    assert execute_operation("sample.read", {"value": 1}, caller) == Result(value=1)
    for name, payload in [("sample.write", {"value": 1}), ("job.start", {"operation": "sample.parse"})]:
        with pytest.raises(OperationError) as denied:
            execute_operation(name, payload, caller)
        assert (denied.value.code, denied.value.status_code) == ("forbidden", 403)
        assert "read-only" in denied.value.detail
    resolve.assert_not_called()
    handler.assert_not_called()


class WorkspaceRequest(Request):
    workspace: str


def test_workspace_restricts_reads_before_ownership_checks(monkeypatch, isolated_registry):
    ws = "users/alice/tasks/one"
    caller = replace(CALLER, workspaces=frozenset({ws}), staged_only=True)
    operation(**dict(READ, input=WorkspaceRequest))(echo)
    operation(**dict(READ, name="sample.account"))(echo)
    operations._registry["job.get"] = isolated_registry["job.get"]
    job = Mock(type=TaskType.NOTE, short_id="one", clerk_user_id="clerk_bob")
    monkeypatch.setattr(job_operations.task_manager, "get_task", lambda _: job)

    assert execute_operation("sample.read", {"workspace": ws, "value": 1}, caller) == Result(value=1)
    for name, payload in [
        ("sample.read", {"workspace": "users/alice/tasks/two", "value": 1}),
        ("sample.account", {"value": 1}),
        ("job.get", {"job_id": "foreign"}),
    ]:
        with pytest.raises(OperationError) as denied:
            execute_operation(name, payload, caller)
        assert (denied.value.code, denied.value.status_code) == ("forbidden", 403)
    job.clerk_user_id = caller.user.clerk_user_id
    assert operation_workspace(job_operations.JobRequest(job_id="owned"), caller) == ws


def test_locators_require_unambiguous_workspace(monkeypatch):
    with pytest.raises(OperationDeclarationError, match="workspace"):
        workspace_locator("workspace")(Mock())
    ws = "users/alice/tasks/one"
    monkeypatch.setattr(edit_operations, "paper_document_ids", lambda _: {"paper"})
    for task_id in ("../one", " one", "paper"):
        assert operation_workspace(edit_operations.ProposeEdit(task_id=task_id, content="x"), CALLER) is None
    assert operation_workspace(edit_operations.ProposeEdit(task_id="one", content="x"), CALLER) == ws

    store = Mock()
    monkeypatch.setattr(checkpoint_operations, "get_artifact_store", lambda: store)
    store.get_checkpoint.return_value = Mock(workspace=ws)
    rewind = checkpoint_operations.RewindCheckpoint
    assert operation_workspace(rewind(checkpoint_id="id"), CALLER) == ws
    assert operation_workspace(rewind(checkpoint_id="id", workspace=ws), CALLER) == ws
    assert operation_workspace(rewind(checkpoint_id="id", workspace="other"), CALLER) is None
    store.get_checkpoint.return_value = None
    assert operation_workspace(rewind(checkpoint_id="missing", workspace=ws), CALLER) is None


def test_bound_note_edit_is_rejected_before_projecting_the_note(monkeypatch, isolated_registry):
    ws = "users/alice/tasks/one"
    caller = replace(CALLER, workspaces=frozenset({ws}), staged_only=True)
    monkeypatch.setattr(edit_operations, "paper_document_ids", lambda _: set())
    save = Mock()
    monkeypatch.setattr(edit_operations.note_store, "save_note", save)
    operations._registry["note.apply_edit"] = replace(
        isolated_registry["note.apply_edit"], resolve=Mock(return_value=ws)
    )
    with pytest.raises(OperationError) as denied:
        execute_operation("note.apply_edit", {"task_id": "one", "content": "new", "base_version": 0}, caller)
    assert (denied.value.code, denied.value.status_code) == ("forbidden", 403)
    save.assert_not_called()


def test_bound_job_carries_staged_only_through_dispatch_and_restores_legacy_context(monkeypatch):
    manager = Mock()
    monkeypatch.setattr(execution, "task_manager", manager)
    ws = "users/alice/tasks/one"
    caller = replace(CALLER, workspaces=frozenset({ws}), staged_only=True)
    outer = OpContext("run", "agent")

    @operation(**dict(WRITE, mode="job", output=JobHandle, input=WorkspaceRequest))
    def launch(request, call):
        execution.start_run("celery", "job")
        return JobHandle(job_id="job", status="queued")

    start_job("sample.write", {"workspace": ws, "value": 1}, OperationCall(caller, None, outer))
    result = manager.update_task_status.call_args.kwargs["result"]
    task = Mock(result=result)
    assert execution.job_write_context(task) == replace(outer, staged_only=True)
    del result["operation"]["staged_only"]
    assert execution.job_write_context(task) == outer


def test_worker_keeps_outer_context_and_explicit_writer_or_group():
    outer = OpContext("run", "agent", "run-1")
    defaults = dict(producer="plugin", writer_type=None, writer_id=None, run_id=None, group_id=None)
    with write_context(outer), write_context(None):
        assert current_write_context() is outer
        assert resolve_op_context(**dict(defaults, group_id="manual")) == replace(outer, group_id="manual")
        assert resolve_op_context(**dict(defaults, writer_type="user")) == OpContext(
            "user", "plugin", None, outer.group_id
        )
        assert resolve_op_context(**dict(defaults, writer_id="other")) == OpContext(
            "plugin", "other", None, outer.group_id
        )
        assert resolve_op_context(**dict(defaults, run_id="run-2")) == OpContext(
            "run", "run-2", "run-2", outer.group_id
        )
    assert current_write_context() is None


@pytest.fixture
def workspace(monkeypatch):
    if engine.dialect.name != "postgresql":
        pytest.skip("artifact checkpoints run on PostgreSQL")
    monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "sqlalchemy")
    register_builtin_rewind_hooks()
    folder = get_app_dir(f"users/alice/tasks/task-{uuid4().hex}")
    workspace = workspace_for_task_folder(folder)
    yield folder, workspace
    get_artifact_store().delete_workspaces([workspace])
    if use_object_storage():
        service = S3Service()
        for obj in service.list_files_strict(prefix=f"{workspace}/"):
            service.delete_file(obj["name"])
    shutil.rmtree(folder)


def test_bound_write_forbids_accepted_and_groups_staged_checkpoints(workspace):
    _, ws = workspace
    caller = replace(CALLER, workspaces=frozenset({ws}), staged_only=True)
    store = get_artifact_store()
    key = (ws, "note.outline", "outline")

    @operation(**dict(WRITE, input=WorkspaceRequest))
    def save(request, call):
        status = "accepted" if request.value == 1 else "staged"
        store.put_text(*key, "draft", status=status)
        return Result(value=request.value)

    with pytest.raises(OperationError) as denied:
        execute_operation("sample.write", {"workspace": ws, "value": 1}, caller)
    assert (denied.value.code, denied.value.status_code) == ("forbidden", 403)
    assert current_write_context() is None
    group_id = str(uuid4())
    execute_operation("sample.write", {"workspace": ws, "value": 2}, caller, group_id=group_id)
    (record,) = store.list_workspace_checkpoints(ws)
    assert record.group_id == group_id
    assert store.head(*key) is None


def test_writes_share_caller_and_undo_group_while_reads_leave_no_checkpoint(workspace):
    folder, ws = workspace
    store = get_artifact_store()
    key = (ws, "slides.page_analysis", "all_pages")
    old = {"page_001": {"summary": "original"}}
    store.put_json(*key, old)

    @operation(**WRITE)
    def update(request, call):
        assert call.target is call.caller.user
        assert call.write is current_write_context()
        for summary in ("draft", "final"):
            store.put_json(*key, {"page_001": {"summary": summary}})
        return Result(value=request.value)

    @operation(**READ)
    def read(request, call):
        assert call.write is None and current_write_context() is None
        return Result(value=store.head(*key).version)

    caller = replace(CALLER, writer_type="run", writer_id="agent", run_id="run-1")
    execute_operation("sample.write", {"value": 1}, caller)
    assert current_write_context() is None
    assert execute_operation("sample.read", Result(value=1), CALLER) == Result(value=3)
    initial, first, second = store.list_workspace_checkpoints(ws)
    assert initial.group_id != first.group_id == second.group_id
    for record in (first, second):
        assert (record.writer_type, record.writer_id, record.run_id) == ("run", "agent", "run-1")
    undo_group(first.group_id)
    assert store.read_json(store.head(*key)) == old
    assert json.loads((Path(folder) / "slides_img" / "all_pages.json").read_text()) == old


def test_plugin_only_operation_rejects_sessions_and_writes_as_the_plugin(workspace):
    _, ws = workspace
    caller = replace(CALLER, workspaces=frozenset({ws}))
    plugin = replace(caller, plugin_id="ghost")
    store = get_artifact_store()
    key = (ws, "note.outline", "outline")
    seen = {}

    @operation(**dict(WRITE, name="sample.plugin", plugin_only=True, input=WorkspaceRequest))
    def save(request, call):
        seen["write"] = call.write
        store.put_text(*key, "plugin content")
        return Result(value=request.value)

    with pytest.raises(OperationError) as denied:
        execute_operation("sample.plugin", {"workspace": ws, "value": 1}, caller)
    assert (denied.value.code, denied.value.status_code) == ("forbidden", 403)
    assert denied.value.detail == "Only a plugin can call sample.plugin"
    assert store.head(*key) is None

    execute_operation("sample.plugin", {"workspace": ws, "value": 1}, plugin)
    assert (seen["write"].writer_type, seen["write"].writer_id) == ("plugin", "ghost")
    (checkpoint,) = store.list_workspace_checkpoints(ws)
    assert (checkpoint.writer_type, checkpoint.writer_id) == ("plugin", "ghost")


@pytest.mark.parametrize("job", [True, False])
def test_unknown_operation(job):
    with pytest.raises(OperationError) as error:
        if job:
            start_job("sample.missing", {}, OperationCall(CALLER, None, None))
        else:
            execute_operation("sample.missing", {}, CALLER)
    assert (error.value.code, error.value.status_code) == ("unknown_operation", 404)


def test_job_dispatch_enforces_target_mode_scope_input_and_ownership_in_outer_group():
    resolve = Mock(return_value=None)
    handle = JobHandle(job_id="1", status="queued")
    handler = Mock(return_value=handle)
    operation(**dict(WRITE, mode="job", output=JobHandle, resolve=resolve))(handler)
    operation(**READ)(echo)
    outer = []

    @operation(**dict(WRITE, name="job.start", scope="jobs:start", output=JobHandle))
    def launch(request, call):
        outer.append(call.write)
        return start_job("sample.write", {"value": request.value - 1}, call)

    with pytest.raises(OperationError, match="job.start") as direct:
        execute_operation("sample.write", {}, CALLER)
    assert (direct.value.code, direct.value.status_code) == ("job_required", 400)
    with pytest.raises(OperationError) as sync:
        start_job("sample.read", {}, OperationCall(CALLER, None, None))
    assert (sync.value.code, sync.value.status_code) == ("not_a_job", 400)
    limited = replace(CALLER, scopes=frozenset({"jobs:start"}))
    with pytest.raises(OperationError) as denied:
        execute_operation("job.start", {"value": 1}, limited)
    assert denied.value.code == "forbidden"
    with pytest.raises(OperationError) as invalid:
        execute_operation("job.start", {"value": 1}, CALLER)
    assert invalid.value.code == "invalid_input"
    resolve.assert_not_called()
    with pytest.raises(OperationError) as missing:
        execute_operation("job.start", {"value": 2}, CALLER)
    assert missing.value.code == "not_found"
    handler.assert_not_called()
    resolve.return_value = "owned"
    assert execute_operation("job.start", {"value": 2}, CALLER) is handle
    request, call = handler.call_args.args
    assert request == Request(value=1)
    assert call.target == "owned" and call.caller is CALLER
    assert call.write is outer[-1] and call.write.writer_id == "alice"
    assert current_write_context() is None


def _imports(path):
    for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
        if isinstance(node, ast.Import):
            for alias in node.names:
                yield alias.name
        elif isinstance(node, ast.ImportFrom):
            module = resolve_name("." * node.level + (node.module or ""), "app.kernel")
            for alias in node.names:
                yield f"{module}.{alias.name}"


def test_kernel_import_boundaries():
    kernel = Path(operations.__file__).parent
    allowed = {"kernel", "auth", "core", "shared", "persistence"}
    for path in kernel.glob("*.py"):
        for name in _imports(path):
            parts = name.split(".")
            assert parts[0] != "plugins" and parts[:2] not in (["app", "vibe_study"], ["app", "cheatsheet"]), (
                path,
                name,
            )
            if path.name == "operations.py" and parts[0] == "app":
                assert len(parts) >= 2 and parts[1] in allowed, name
