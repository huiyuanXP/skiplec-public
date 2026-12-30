"""Run targeted Markdown repairs through the job and note edit operations."""

from unittest.mock import Mock, patch

import pytest

from app.auth.dependencies import CurrentUser
from app.document_parsing.task_service import TaskStatus, task_manager
from app.gateway.errors import InsufficientBalanceError
from app.kernel import recipe_runner
from app.kernel.artifact_legacy import record_note_final
from app.kernel.artifacts import get_artifact_store, input_lineage_of, record_json_artifact, record_text_artifact
from app.kernel.operations import OperationCaller, OperationError, execute_operation
from app.note_generation import step_jobs
from app.note_generation.chaptered import render_check, writer
from app.notes import note_store
from app.shared.agents_bridge import AgentBridgeError
from app.shared.path_helper import UniversalFileHandler
from tests.note_generation import test_step_jobs as jobs
from tests.note_generation.test_render_check import BROKEN, FIXED, FakeAgent
from tests.note_generation.test_render_operations import needs_node

pytestmark = needs_node
folder, dispatch, models = jobs.folder, jobs.dispatch, jobs.models
BODY = f"{BROKEN}\n \t\n{BROKEN}\n\nKeep me.  \n"
CANDIDATE = f"{BROKEN}\n \t\n{FIXED}\n\nKeep me.  \n"


@pytest.fixture
def agent(monkeypatch):
    run = Mock(side_effect=FakeAgent({"b2": FIXED, "b3": "Changed"}))

    def stream(payload, _on_event=None, **kwargs):
        return run(payload, **kwargs)

    monkeypatch.setattr(recipe_runner, "run_agent_stream", stream)
    return run


@pytest.fixture
def source(folder, agent):
    note_store.save_note(jobs.OWNER.username, folder.name, BODY, source="import")
    report = execute_operation("note.render_check", {"task_id": folder.name}, jobs.CALLER)
    assert [block.id for block in report.blocks] == ["b1", "b2"]
    return report.source.model_dump()


def _start(folder, source, block_ids=("b2",), *, caller=jobs.CALLER, **params):
    data = {"task_id": folder.name, "source": source, "block_ids": list(block_ids), **params}
    handle = execute_operation("job.start", {"operation": "note.repair_block", "input": data}, caller)
    assert handle.status == "pending"
    return handle.job_id


def _run(folder, source, *args, expected=TaskStatus.COMPLETED, **params):
    job = _start(folder, source, *args, **params)
    step_jobs.run_note_step(job)
    task = task_manager.get_task(job)
    assert task.status == expected, task.error_message
    return task


def _head(folder):
    return jobs._head(folder, "note.repair", "blocks")


def test_targeted_repair_and_reuse_pins_source_and_only_edits_selected_failures(folder, source, agent, models):
    original = jobs._head(folder, "note.final", "note")
    task = _run(folder, source, ["b3", "b2", "b2"])
    workflow = task.result["workflow"]
    assert workflow["step"] == "repair"
    assert workflow["input"]["source"] == source
    assert workflow["input"]["block_ids"] == ["b2", "b3"]
    assert models.env.call_args.kwargs["task_id"] == task.id
    assert "provider" not in agent.call_args.args[0]
    assert agent.call_args.kwargs["env"] == models.env.return_value
    assert agent.call_args.args[0]["tool_context"]["document"]["editable"] == ["b2"]
    head = _head(folder)
    jobs._check_step(task, head, 10)
    assert head.input_lineage == input_lineage_of(original)
    assert head.content_ref["media_type"] == "text/markdown"
    assert head.validation_report["repaired_blocks"] == 1
    assert head.validation_report["repaired_ids"] == ["b2"]
    assert "remaining_ids" not in head.validation_report
    assert "remaining" not in head.validation_report
    assert task.result["step"]["repaired"] == ["b2"]
    assert task.result["step"]["remaining"] == []
    assert get_artifact_store().read_text(head).encode() == CANDIDATE.encode()
    assert UniversalFileHandler.read_current_file(str(folder / "note.md")) == BODY
    assert jobs._head(folder, "note.final", "note") == original
    assert not UniversalFileHandler.list_tree(str(folder / "note_parts" / "repair"))

    repeated = _run(folder, source, ["b2", "b3"])
    jobs._check_step(repeated, head, 0, reused=True)
    assert _head(folder) == head
    agent.assert_called_once()
    assert not _run(folder, source, ["b2", "b3"], regenerate=True).result["step"]["reused"]
    assert agent.call_count == 2


def test_repair_registers_legacy_body_and_uses_real_lineage(folder, agent):
    assert UniversalFileHandler.write_file(str(folder / "note.md"), BODY.replace("\n", "\r\n"))
    caller = OperationCaller(jobs.OWNER, frozenset({"notes:read"}))
    report = execute_operation("note.render_check", {"task_id": folder.name}, caller)
    assert report.source.version == 0
    assert jobs._head(folder, "note.final", "note") is None
    task = _run(folder, report.source.model_dump())
    original = jobs._head(folder, "note.final", "note")
    assert original.version > 0
    assert _head(folder).input_lineage == input_lineage_of(original)
    assert task.result["step"]["repaired"] == ["b2"]
    agent.assert_called_once()


def test_amended_body_requires_a_fresh_check_before_payment(folder, agent, dispatch):
    note_store.save_note(jobs.OWNER.username, folder.name, BODY, source="edit")
    report = execute_operation("note.render_check", {"task_id": folder.name}, jobs.CALLER)
    source = report.source.model_dump()
    note_store.save_note(jobs.OWNER.username, folder.name, f"New bad $y\n\n{BODY}", source="edit")
    assert jobs._head(folder, "note.final", "note").version == report.source.version
    message = "The note changed since this check. Run note.render_check again."
    with pytest.raises(OperationError) as error:
        _start(folder, source, ["b1"])
    assert (error.value.status_code, error.value.code, error.value.detail) == (409, "conflict", message)
    dispatch.assert_not_called()
    agent.assert_not_called()
    assert _head(folder) is None


def test_partial_repair_keeps_failed_block_and_reuses_only_matching_inputs(folder, source, agent):
    task = _run(folder, source, ["b1", "b2"])
    assert task.result["step"]["repaired"] == ["b2"]
    assert task.result["step"]["remaining"] == ["b1"]
    assert get_artifact_store().read_text(_head(folder)) == CANDIDATE
    assert agent.call_count == 2
    _run(folder, source)
    assert agent.call_count == 3
    record_json_artifact(str(folder), "slides.page_analysis", "deck", {"p01": "Page"})
    _run(folder, source)
    assert agent.call_count == 4
    _run(folder, source, effort="high")
    assert agent.call_count == 5


def test_repair_tracks_original_ids_when_an_edit_splits_a_block(folder, agent):
    note_store.save_note(jobs.OWNER.username, folder.name, "Bad $x\n\nAlso bad $x", source="edit")
    report = execute_operation("note.render_check", {"task_id": folder.name}, jobs.CALLER)
    source = report.source.model_dump()
    ids = [block.id for block in report.blocks]
    assert ids == ["b1", "b2"]
    agent.side_effect = FakeAgent({"b1": "Good $x$\n\nAnother paragraph"})
    for reused in (False, True):
        result = _run(folder, source, ids).result["step"]
        assert result["reused"] is reused
        assert result["repaired"] == ["b1"]
        assert result["remaining"] == ["b2"]
        assert _head(folder).validation_report["remaining_ids"] == ["b2"]
    assert get_artifact_store().read_text(_head(folder)) == "Good $x$\n\nAnother paragraph\n\nAlso bad $x"
    assert agent.call_count == 2


def test_paid_draft_survives_failed_registration_and_wins_over_previous_head(folder, source, agent):
    _run(folder, source)
    original = _head(folder)
    agent.side_effect = FakeAgent({"b2": "Second repair"})
    with patch.object(step_jobs, "record_text_artifact", side_effect=RuntimeError("interrupted")):
        task = _run(folder, source, regenerate=True, expected=TaskStatus.FAILED)
    assert task.error_message == "interrupted"
    assert _head(folder) == original
    directory = str(folder / ".note_steps" / "repair")
    assert UniversalFileHandler.list_tree(directory)
    retried = _run(folder, source)
    head = _head(folder)
    jobs._check_step(retried, head, 0, reused=True)
    assert "Second repair" in get_artifact_store().read_text(head)
    assert agent.call_count == 2
    assert not UniversalFileHandler.list_tree(directory)


def test_a_refused_repair_preserves_the_head_and_allows_paid_retry(folder, source, agent):
    refusal = InsufficientBalanceError("Insufficient balance")
    _run(folder, source)
    original = _head(folder)
    agent.side_effect = AgentBridgeError("refused")
    with (
        patch.object(step_jobs, "balance_refusal", return_value=refusal),
        patch.object(recipe_runner, "balance_refusal", return_value=refusal),
    ):
        failed = _run(folder, source, regenerate=True, expected=TaskStatus.FAILED)
    assert "Blocks still have rendering issues: b2" in failed.error_message
    assert str(refusal) in failed.error_message
    assert _head(folder) == original
    assert agent.call_count == 2
    agent.side_effect = FakeAgent({"b2": FIXED})
    assert not _run(folder, source, regenerate=True).result["step"]["reused"]


def test_invalid_start_and_conflicting_repairs_never_reach_model(folder, source, dispatch, agent):
    def denied(status, ref=source, **kwargs):
        with pytest.raises(OperationError) as error:
            _start(folder, ref, **kwargs)
        assert error.value.status_code == status
        return error.value.detail

    denied(403, caller=OperationCaller(jobs.OWNER, frozenset({"jobs:run", "notes:read"})))
    denied(404, caller=OperationCaller.session(CurrentUser(username="other", clerk_user_id="other", role="user")))
    denied(422, {"kind": "note.final", "key": "note"})
    denied(422, {key: value for key, value in source.items() if key != "sha256"})
    denied(422, {**source, "sha256": "A" * 64})
    denied(422, {**source, "kind": "note.repair", "version": 0})
    denied(404, {**source, "version": 99})
    denied(422, block_ids=[])
    denied(422, block_ids=[f"b{i}" for i in range(11)])
    denied(404, block_ids=["b1", "b9"])
    assert "already render correctly" in denied(409, block_ids=["b3"])
    html = record_note_final(str(folder), "<p>HTML</p>", file_name="note.html")
    denied(409, {**source, "version": html.version})
    data = record_text_artifact(str(folder), "note.merged", "note", "{}", media_type="application/json")
    denied(409, {**source, "kind": data.kind, "key": data.key, "version": data.version})
    with patch.object(render_check, "check_markdown", side_effect=AgentBridgeError("CLI failed")):
        denied(503)
    dispatch.assert_not_called()
    job = _start(folder, source)
    denied(409, block_ids=["b1"])
    dispatch.assert_called_once_with(task_id=job)
    agent.assert_not_called()


@pytest.mark.parametrize("concurrent_save", [False, True])
def test_preview_and_apply_repair_require_the_reviewed_version(folder, source, concurrent_save):
    task = _run(folder, source)
    request = {"task_id": folder.name, "artifact": task.result["step"]["artifact"]}
    preview = execute_operation("note.propose_edit", request, jobs.CALLER)
    assert preview.changed and f"+{FIXED}" in preview.diff
    request["base_version"] = preview.base_version
    if concurrent_save:
        note_store.save_note(jobs.OWNER.username, folder.name, "My edit", source="edit")
        with pytest.raises(OperationError) as conflict:
            execute_operation("note.apply_edit", request, jobs.CALLER)
        assert conflict.value.status_code == 409
    else:
        saved = execute_operation("note.apply_edit", request, jobs.CALLER)
        assert saved.version == preview.base_version + 1
    expected = "My edit" if concurrent_save else CANDIDATE
    assert UniversalFileHandler.read_current_file(str(folder / "note.md")) == expected


def test_repair_without_citation_sources_checks_only_rendering(folder, agent):
    body = f"{BROKEN} *slides-[d6bc70c6_404]\n\nKeep me.\n"
    note_store.save_note(jobs.OWNER.username, folder.name, body, source="import")
    report = execute_operation("note.render_check", {"task_id": folder.name}, jobs.CALLER)
    assert [block.id for block in report.blocks] == ["b1"]
    source = report.source.model_dump()
    agent.side_effect = FakeAgent({"b1": f"{FIXED} *slides-[d6bc70c6_404]"})

    task = _run(folder, source, ["b1"])

    assert task.result["step"]["repaired"] == ["b1"]
    assert task.result["step"]["remaining"] == []
    head = _head(folder)
    assert head.validation_report["issues_before"] == 1
    repaired = get_artifact_store().read_text(head)
    assert FIXED in repaired and "*slides-[d6bc70c6_404]" in repaired and BROKEN not in repaired


def test_cancel_during_second_round_resumes_only_unfinished_blocks(folder, source, agent):
    ids = ["b1", "b2"]
    job = _start(folder, source, ids)
    edits = FakeAgent({"b1": "First\n\nExtra paragraph"})
    calls = []

    def cancel_second(payload, **kwargs):
        calls.append(list(payload["tool_context"]["document"]["editable"]))
        if len(calls) == 2:
            execute_operation("job.cancel", {"job_id": job}, jobs.CALLER)
            assert kwargs["cancel_event"].wait(15)
            raise AgentBridgeError("Agent run was cancelled")
        return edits(payload, **kwargs)

    agent.side_effect = cancel_second
    with pytest.raises(writer.GenerationCancelled):
        step_jobs.run_note_step(job)
    assert task_manager.get_task(job).status == TaskStatus.CANCELLED
    assert _head(folder) is None
    edits.edits = {"b2": FIXED}
    result = _run(folder, source, ids).result["step"]
    assert calls == [ids, ["b2"], ["b2"]]
    assert result["repaired"] == ids
    assert result["remaining"] == []
    assert get_artifact_store().read_text(_head(folder)) == CANDIDATE.replace(BROKEN, "First\n\nExtra paragraph")
    assert UniversalFileHandler.read_current_file(str(folder / "note.md")) == BODY


def test_retry_keeps_both_rounds_ahead_of_the_previous_head(folder, source, agent, failing_storage):
    ids = ["b1", "b2"]
    _run(folder, source, ids)
    previous = _head(folder)
    agent.reset_mock()
    edits = FakeAgent({"b2": "New second"})
    candidate = BODY.replace(BROKEN, "New first", 1).replace(BROKEN, "New second")

    def edit(payload, **kwargs):
        reply = edits(payload, **kwargs)
        edits.edits = {"b1": "New first"}
        return reply

    agent.side_effect = edit
    directory = folder / ".note_steps" / "repair" / ".regenerate"
    with failing_storage("PutObject", ".regenerate/repair.md"):
        failed = _run(folder, source, ids, regenerate=True, expected=TaskStatus.FAILED)
    assert "Could not save repair.md" in failed.error_message
    # Another worker can recover only what reached object storage.
    for path in directory.iterdir():
        path.unlink()
    assert _head(folder) == previous
    result = _run(folder, source, ids).result["step"]
    assert result["repaired"] == ids
    assert result["remaining"] == []
    assert [p["tool_context"]["document"]["editable"] for p in edits.payloads] == [ids, ["b1"]]
    assert get_artifact_store().read_text(_head(folder)) == candidate
    assert _head(folder).validation_report["repair_rounds"] == 2
