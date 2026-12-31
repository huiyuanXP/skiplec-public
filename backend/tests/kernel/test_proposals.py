"""Proposed writes, user decisions and agent-visible outcomes."""

import hashlib
import json
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from datetime import timedelta
from decimal import Decimal
from pathlib import Path
from threading import Event
from unittest.mock import Mock
from uuid import uuid4
from zipfile import ZipFile

import pytest
from fastapi.testclient import TestClient

from app.auth.account_export import build_export_archive
from app.auth.account_store import Account
from app.auth.dependencies import CurrentUser, get_current_user
from app.kernel import operations, proposals
from app.kernel.artifacts import get_artifact_store
from app.kernel.operations import ALL_SCOPES, OperationCaller, OperationError, execute_operation
from app.kernel.proposals import apply_proposal, get_proposal, list_proposals, reject_proposal
from app.kernel.retention import run_retention
from app.main import app
from app.notes import note_store, share_helpers
from app.shared.path_helper import StorageReadError, StorageWriteError, UniversalFileHandler
from app.shared.user_paths import get_user_app_path
from tests.conftest import create_user

TASK = "abc12345"
TITLE = "Gradient descent"
EDIT = {"task_id": TASK, "content": "new\n", "base_version": 1}
OTHER = CurrentUser(username="other", clerk_user_id="clerk_other", role="user")


@pytest.fixture
def agent(data_tmp_path):
    username = data_tmp_path.parent.name
    user = CurrentUser(username=username, clerk_user_id=f"clerk_{username}", role="user")
    (data_tmp_path / TASK).mkdir()
    note_store.save_note(username, TASK, "old\n", source="import", file_name=f"{TITLE}.md")
    yield OperationCaller(user, ALL_SCOPES, writer_id="token:one", writer_label="Assistant", write_tier="propose")
    get_artifact_store().delete_workspaces([_workspace(user)])


@pytest.fixture
def api(monkeypatch, agent):
    monkeypatch.setitem(app.dependency_overrides, get_current_user, lambda: agent.user)
    return TestClient(app)


def _workspace(user):
    return f"users/{user.username}/tasks/{TASK}"


def _note(user):
    return UniversalFileHandler.read_stored(get_user_app_path(user.username, f"tasks/{TASK}/{TITLE}.md"))


def _edit(agent):
    return execute_operation("note.apply_edit", EDIT, agent)


def _assert_error(status, fn, *args):
    with pytest.raises(OperationError) as error:
        fn(*args)
    assert error.value.status_code == status


def test_note_approval_and_rewind_preserve_agent_identity(agent, api):
    user = agent.user
    workspace = _workspace(user)
    store = get_artifact_store()
    preview = execute_operation("note.propose_edit", EDIT, agent)
    with ThreadPoolExecutor(2) as pool:
        first, second = pool.map(_edit, [agent, agent])
    assert first == second
    assert first.diff == preview.diff and "-old\n+new\n" in first.diff
    assert first.status == "pending" and "proposal.get" in first.message
    assert _note(user) == "old\n"
    (initial,) = store.list_workspace_checkpoints(workspace)
    (pending,) = api.get("/api/proposals?status=pending").json()
    assert pending["id"] == first.proposal_id and pending["input"]["content"] == EDIT["content"]
    assert pending["diff"] == first.diff and pending["writer_label"] == agent.writer_label
    assert pending["target_title"] == TITLE

    url = f"/api/proposals/{first.proposal_id}/apply"
    result = api.post(url).json()
    assert result["status"] == "applied" and result["result"]["version"] == 2
    assert result["decided_at"] and result["error"] is None
    assert api.post(url).status_code == 409
    assert api.get("/api/proposals?status=pending").json() == []
    assert _note(user) == "new\n"
    _, saved = store.list_workspace_checkpoints(workspace)
    assert (saved.writer_type, saved.writer_id) == ("user", "token:one")
    assert saved.group_id == result["result"]["checkpoint_group_id"]

    rewind = execute_operation("checkpoint.rewind", {"checkpoint_id": initial.id}, agent)
    assert get_proposal(user, rewind.proposal_id).target_title == TITLE
    assert "-new\n+old" in rewind.diff and _note(user) == "new\n"
    assert apply_proposal(user, rewind.proposal_id).status == "applied"
    assert _note(user) == "old\n"


def test_plugin_only_proposal_applies_as_the_plugin(agent, monkeypatch):
    user = agent.user
    store = get_artifact_store()
    workspace = _workspace(user)
    op = operations._registry["note.apply_edit"]
    monkeypatch.setitem(operations._registry, "note.apply_edit", replace(op, plugin_only=True))
    plugin = replace(agent, plugin_id="ghost")

    pending = execute_operation("note.apply_edit", EDIT, plugin)
    item = get_proposal(user, pending.proposal_id)
    assert item.plugin_id == "ghost"
    assert (item.writer_type, item.writer_id) == ("plugin", "ghost")
    assert _note(user) == "old\n"

    applied = apply_proposal(user, pending.proposal_id)
    assert applied.status == "applied", applied.error
    assert _note(user) == "new\n"
    _, saved = store.list_workspace_checkpoints(workspace)
    assert (saved.writer_type, saved.writer_id) == ("plugin", "ghost")


@pytest.mark.parametrize("source", ["replace", "edit"])
def test_rewind_requires_review_after_a_save(agent, source):
    user = agent.user
    store = get_artifact_store()
    workspace = _workspace(user)
    (initial,) = store.list_workspace_checkpoints(workspace)
    payload = {"checkpoint_id": initial.id}
    session = OperationCaller.session(user)
    execute_operation("note.apply_edit", {**EDIT, "source": source}, session)
    before = store.head(workspace, "note.final", "note")
    pending = execute_operation("checkpoint.rewind", payload, agent)
    assert "-new\n+old" in pending.diff
    assert execute_operation("checkpoint.rewind", payload, agent) == pending

    change = {**EDIT, "content": "now\n", "base_version": 2, "source": source}
    execute_operation("note.apply_edit", change, session)
    after = store.head(workspace, "note.final", "note")
    assert after.version == before.version + (0 if source == "edit" else 1)
    assert before.content_ref["sha256"] != after.content_ref["sha256"]
    refreshed = execute_operation("checkpoint.rewind", payload, agent)
    failed = apply_proposal(user, pending.proposal_id)
    assert failed.status == "failed" and "重新审阅" in failed.error
    assert get_proposal(user, pending.proposal_id) == failed
    _assert_error(409, execute_operation, "checkpoint.rewind", failed.input, replace(agent, write_tier="auto"))
    assert _note(user) == "now\n"
    assert store.head(workspace, "note.final", "note") == after

    assert refreshed.proposal_id != pending.proposal_id and "-now\n+old" in refreshed.diff
    assert apply_proposal(user, refreshed.proposal_id).status == "applied"
    assert _note(user) == "old\n"


def test_rewind_requires_review_when_a_missing_head_appears(agent):
    user = agent.user
    store = get_artifact_store()
    workspace = _workspace(user)
    (initial,) = store.list_workspace_checkpoints(workspace)
    store.supersede_head(workspace, "note.final", "note")
    pending = execute_operation("checkpoint.rewind", {"checkpoint_id": initial.id, "expected_heads": []}, agent)
    assert get_proposal(user, pending.proposal_id).input["expected_heads"] == [
        {"kind": "note.final", "key": "note", "version": None, "digest": None}
    ]
    execute_operation("note.apply_edit", EDIT, OperationCaller.session(user))
    failed = apply_proposal(user, pending.proposal_id)
    assert failed.status == "failed" and "重新审阅" in failed.error
    assert _note(user) == "new\n"


@pytest.mark.parametrize("tier", ["propose", "auto"])
@pytest.mark.parametrize("snapshot", ["hidden", None])
def test_token_cannot_submit_editor_snapshot(agent, tier, snapshot):
    store = get_artifact_store()
    workspace = _workspace(agent.user)
    initial = store.list_workspace_checkpoints(workspace)
    payload = {**EDIT, "before_replace_content": snapshot}
    _assert_error(422, execute_operation, "note.apply_edit", payload, replace(agent, write_tier=tier))
    assert list_proposals(agent.user) == []
    assert store.list_workspace_checkpoints(workspace) == initial
    assert _note(agent.user) == "old\n"


@pytest.mark.parametrize("tier", ["propose", "auto"])
def test_token_edits_have_independent_checkpoints(agent, tier):
    caller = replace(agent, write_tier=tier)
    groups = []
    for version, content in enumerate(("first", "second"), start=1):
        payload = {"task_id": TASK, "base_version": version, "source": "edit", "content": content}
        result = execute_operation("note.apply_edit", payload, caller)
        if tier == "propose":
            applied = apply_proposal(agent.user, result.proposal_id)
            assert applied.status == "applied"
            groups.append(applied.result["checkpoint_group_id"])
        else:
            groups.append(result.checkpoint_group_id)
    assert all(groups) and groups[0] != groups[1]
    records = get_artifact_store().list_workspace_checkpoints(_workspace(agent.user))
    assert [record.group_id for record in records[1:]] == groups


def test_title_is_saved_once_and_older_proposals_remain_readable(agent, monkeypatch):
    reader = Mock(side_effect=[TITLE, "Renamed"])
    monkeypatch.setattr(share_helpers, "find_note_title", reader)
    pending = _edit(agent)
    assert _edit(agent).proposal_id == pending.proposal_id
    item = get_proposal(agent.user, pending.proposal_id)
    assert item.target_title == TITLE
    reader.assert_called_once_with(agent.user.username, TASK)

    path = get_user_app_path(agent.user.username, f".proposals/{item.id}.json")
    assert UniversalFileHandler.write_file(path, item.model_dump_json(exclude={"target_title"}), require_s3_sync=True)
    assert get_proposal(agent.user, item.id).target_title is None


def test_missing_or_unreadable_title_keeps_proposal_pending(agent, monkeypatch):
    pending = execute_operation("knowledge.create", {"term": "Gradient descent"}, agent)
    assert get_proposal(agent.user, pending.proposal_id).target_title is None

    warning = Mock()
    monkeypatch.setattr(proposals.logger, "warning", warning)
    monkeypatch.setattr(share_helpers, "find_note_title", Mock(side_effect=["  ", StorageReadError("unavailable")]))
    for writer in ("token:one", "token:two"):
        pending = _edit(replace(agent, writer_id=writer))
        item = get_proposal(agent.user, pending.proposal_id)
        assert item.status == "pending" and item.target_title is None
    warning.assert_called_once()


def test_paper_proposal_uses_owned_document_title(agent):
    path = get_user_app_path(agent.user.username, "PaperReader/paper-1/paper_reader_metadata.json")
    assert UniversalFileHandler.write_file(path, json.dumps({"display_name": "Optimization"}), require_s3_sync=True)
    job = {"operation": "paper.parse_layout", "input": {"task_id": "paper-1"}}
    _assert_error(404, execute_operation, "job.start", job, replace(agent, user=OTHER))
    pending = execute_operation("job.start", job, agent)
    assert get_proposal(agent.user, pending.proposal_id).target_title == "Optimization"
    translation = {"task_id": "paper-1", "file_name": "paper.md", "model": "test", "block_ids": ["p0-b1"]}
    pending = execute_operation("paper.translate_blocks", translation, agent)
    assert get_proposal(agent.user, pending.proposal_id).target_title == "Optimization"

    store = get_artifact_store()
    workspace = f"users/{agent.user.username}/PaperReader/paper-1"
    try:
        store.put_json(workspace, "paper.layout", "layout.json", {"pages": []})
        (record,) = store.list_workspace_checkpoints(workspace)
        pending = execute_operation("checkpoint.rewind", {"checkpoint_id": record.id}, agent)
        assert get_proposal(agent.user, pending.proposal_id).target_title == "Optimization"
    finally:
        store.delete_workspaces([workspace])


def test_reject_and_stale_base_version(agent, api):
    first = _edit(agent)
    url = f"/api/proposals/{first.proposal_id}"
    assert api.post(url + "/reject").json()["status"] == "rejected"
    assert api.post(url + "/apply").status_code == 409
    assert _note(agent.user) == "old\n"

    retry = _edit(agent)
    assert retry.proposal_id != first.proposal_id
    digest = hashlib.sha256(b"manual").hexdigest()
    with_digest = execute_operation("note.apply_edit", {**EDIT, "in_flight_sha256": digest}, agent)
    execute_operation("note.apply_edit", {**EDIT, "content": "manual"}, OperationCaller.session(agent.user))
    failed = apply_proposal(agent.user, retry.proposal_id)
    assert failed.status == "failed" and "Version conflict" in failed.error
    assert failed == execute_operation("proposal.get", {"proposal_id": retry.proposal_id}, agent)
    assert apply_proposal(agent.user, with_digest.proposal_id).status == "failed"
    assert _note(agent.user) == "manual"
    _assert_error(409, apply_proposal, agent.user, retry.proposal_id)


def test_writer_and_account_visibility(agent, api):
    own = _edit(agent)
    other = replace(agent, writer_id="token:two")
    newer = _edit(other)
    assert own.proposal_id != newer.proposal_id
    payload = {"proposal_id": own.proposal_id}
    _assert_error(404, execute_operation, "proposal.get", payload, other)
    _assert_error(404, execute_operation, "proposal.get", payload, replace(agent, writer_type="plugin"))
    _assert_error(403, execute_operation, "proposal.get", payload, replace(agent, scopes=frozenset()))
    _assert_error(404, get_proposal, OTHER, own.proposal_id)
    _assert_error(404, apply_proposal, OTHER, own.proposal_id)
    _assert_error(404, reject_proposal, OTHER, own.proposal_id)
    for invalid in ("../" + own.proposal_id, "A" * 32, "0" * 32, "123"):
        _assert_error(404, get_proposal, agent.user, invalid)

    (item,) = execute_operation("proposal.list", {"limit": 1}, agent).proposals
    assert item.id == own.proposal_id
    session = OperationCaller.session(agent.user)
    all_items = execute_operation("proposal.list", {}, session).proposals
    assert [item.id for item in all_items] == [newer.proposal_id, own.proposal_id]
    assert execute_operation("proposal.get", payload, session) == item
    _assert_error(422, execute_operation, "proposal.list", {"limit": 201}, agent)
    assert api.get("/api/proposals?status=unknown").status_code == 422


def test_authorization_validation_and_preview_precede_storage(agent):
    _assert_error(403, _edit, replace(agent, scopes=frozenset()))
    _assert_error(403, _edit, replace(agent, workspaces=frozenset({"users/other/tasks/elsewhere"})))
    for base, status in [(-1, 422), (0, 409)]:
        _assert_error(status, execute_operation, "note.apply_edit", {**EDIT, "base_version": base}, agent)
    (record,) = get_artifact_store().list_workspace_checkpoints(_workspace(agent.user))
    foreign = replace(agent, user=OTHER)
    _assert_error(404, execute_operation, "checkpoint.rewind", {"checkpoint_id": record.id}, foreign)
    job = {"operation": "note.plan_outline", "input": {"task_id": TASK}}
    _assert_error(403, execute_operation, "job.start", job, replace(agent, scopes=frozenset({"jobs:run"})))
    _assert_error(422, execute_operation, "job.start", {"operation": "note.plan_outline"}, agent)
    _assert_error(400, execute_operation, "job.start", {"operation": "note.apply_edit"}, agent)
    _assert_error(404, execute_operation, "job.start", job, foreign)
    assert not list_proposals(agent.user) and not list_proposals(OTHER)


def test_job_preview_and_execution(agent, monkeypatch):
    job = {"operation": "note.plan_outline", "input": {"task_id": TASK}}
    op = operations._registry[job["operation"]]
    handler = Mock(return_value=operations.JobHandle(job_id="job", status="queued"))
    monkeypatch.setitem(operations._registry, op.name, replace(op, handler=handler))
    first = execute_operation("job.start", job, agent)
    assert first.diff is None
    assert get_proposal(agent.user, first.proposal_id).target_title == TITLE
    preview = Mock(return_value="job diff")
    monkeypatch.setitem(proposals._previews, op.name, preview)
    second = execute_operation("job.start", job, replace(agent, writer_id="token:two"))
    assert second.diff == "job diff" and preview.call_args.args[0].task_id == TASK
    handler.assert_not_called()
    applied = apply_proposal(agent.user, second.proposal_id)
    assert applied.result == {"job_id": "job", "status": "queued"}
    handler.assert_called_once()
    assert handler.call_args.args[1].write.writer_id == "token:two"


def test_live_double_decision_and_crash_recovery(agent, monkeypatch):
    item = _edit(agent)
    entered = Event()
    release = Event()

    def slow(*args):
        entered.set()
        assert release.wait(10)
        raise RuntimeError("internal details")

    monkeypatch.setattr(operations, "execute_operation", slow)
    with ThreadPoolExecutor(1) as pool:
        future = pool.submit(apply_proposal, agent.user, item.proposal_id)
        try:
            assert entered.wait(10)
            active = get_proposal(agent.user, item.proposal_id)
            assert active.status == "applying"
            _assert_error(409, apply_proposal, agent.user, item.proposal_id)
            _assert_error(409, reject_proposal, agent.user, item.proposal_id)
        finally:
            release.set()
        with pytest.raises(RuntimeError, match="internal details"):
            future.result()
    failed = get_proposal(agent.user, item.proposal_id)
    assert failed.status == "failed" and "internal details" not in failed.error
    proposals._save(agent.user.username, active)
    assert reject_proposal(agent.user, active.id).status == "rejected"


def test_group_diff_binary_and_purged_target(agent):
    ws = _workspace(agent.user)
    store = get_artifact_store()
    group = uuid4().hex
    store.put_text(ws, "note.final", "note", "earlier", group_id=group)
    target = store.put_text(ws, "note.final", "note", "target", group_id=group)
    store.put_bytes(ws, "slides.pages", "page_001", b"a", group_id=group)
    store.put_text(ws, "note.final", "note", "latest")
    store.put_bytes(ws, "slides.pages", "page_001", b"b")
    checkpoint = store.list_group_checkpoints(ws, group)[0]
    payload = {"checkpoint_id": checkpoint.id}
    pending = execute_operation("checkpoint.rewind", payload, agent)
    assert "-latest\n+target" in pending.diff
    assert "slides.pages/page_001: v2 -> v1" in pending.diff
    store.delete_artifacts(ws, [target.id])
    _assert_error(409, execute_operation, "checkpoint.rewind", payload, agent)
    assert len(list_proposals(agent.user)) == 1


def test_approval_preserves_server_grading_of_closed_questions(agent):
    create_user(agent.user.username)
    point = execute_operation("knowledge.create", {"term": "Gradient descent"}, OperationCaller.session(agent.user))
    answer = {
        "point_id": point.point.id,
        "submission_id": "attempt-1",
        "question_type": "choice",
        "stem": "Which method follows the negative gradient?",
        "expected_answer": "B",
        "user_answer": "b",
    }
    pending = execute_operation("knowledge.record_answer", answer, agent)
    applied = apply_proposal(agent.user, pending.proposal_id)
    assert applied.status == "applied", applied.error
    assert applied.result["answer"]["correct"] is True


def test_knowledge_create_proposal_reports_term_notice(agent):
    from app.learning import knowledge_backend

    create_user(agent.user.username)
    term = f"Gradient descent {uuid4().hex[:8]}"
    created = execute_operation(
        "knowledge.create", {"term": term, "definition": "First"}, OperationCaller.session(agent.user)
    )

    pending = execute_operation("knowledge.create", {"term": term, "definition": "Second"}, agent)
    assert pending.notice == "term_exists"
    assert "-First\n+Second\n" in pending.diff
    item = get_proposal(agent.user, pending.proposal_id)
    assert item.notice == "term_exists"

    path = get_user_app_path(agent.user.username, f".proposals/{item.id}.json")
    assert UniversalFileHandler.write_file(path, item.model_dump_json(exclude={"notice"}), require_s3_sync=True)
    assert get_proposal(agent.user, item.id).notice is None

    store = knowledge_backend.get_knowledge_store()
    assert store.delete_points(agent.user.clerk_user_id, [created.point.id]) == [created.point.id]
    trashed = execute_operation(
        "knowledge.create", {"term": term, "definition": "Third"}, replace(agent, writer_id="token:two")
    )
    assert trashed.notice == "term_in_trash"
    assert get_proposal(agent.user, trashed.proposal_id).notice == "term_in_trash"


def test_storage_outage_does_not_approve_or_duplicate(agent, unreadable_object, failing_storage):
    item = _edit(agent)
    path = get_user_app_path(agent.user.username, f".proposals/{item.proposal_id}.json")
    with unreadable_object(path):
        _assert_error(503, _edit, agent)
        with pytest.raises(StorageReadError):
            apply_proposal(agent.user, item.proposal_id)
    with failing_storage("PutObject", f"{item.proposal_id}.json"), pytest.raises(StorageWriteError):
        apply_proposal(agent.user, item.proposal_id)
    (pending,) = list_proposals(agent.user)
    assert pending.id == item.proposal_id and pending.status == "pending"
    assert _note(agent.user) == "old\n"


def test_account_export_and_seven_day_retention(agent):
    user = agent.user
    pending = _edit(agent)
    item = get_proposal(user, pending.proposal_id)
    account = Account(str(uuid4()), "test", user.clerk_user_id, "", user.username, Decimal(0), "user", None, True)
    archive = build_export_archive(account, export_id="test")
    try:
        with ZipFile(archive.path) as data:
            assert json.loads(data.read(f"files/.proposals/{item.id}.json")) == item.model_dump(mode="json")
    finally:
        Path(archive.path).unlink()

    now = item.created_at + timedelta(days=7, seconds=1)
    run_retention(username=user.username, workspace=_workspace(user), now=now)
    assert get_proposal(user, item.id) == item
    run_retention(username=user.username, now=now - timedelta(seconds=2))
    assert get_proposal(user, item.id) == item
    broken = get_user_app_path(user.username, f".proposals/{'0' * 32}.json")
    assert UniversalFileHandler.write_file(broken, "{", require_s3_sync=True)
    run_retention(username=user.username, now=now)
    _assert_error(404, get_proposal, user, item.id)
    assert UniversalFileHandler.read_stored(broken) == "{"
    assert list_proposals(user) == []
    assert _edit(agent).proposal_id != item.id
