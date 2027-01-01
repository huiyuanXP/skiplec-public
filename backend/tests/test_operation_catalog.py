"""Application startup exposes a complete, JSON-serializable operation catalog."""

import json

import pytest

import app.main  # noqa: F401
from app.auth.dependencies import CurrentUser
from app.kernel.operations import OperationCaller, OperationError, describe_operations, execute_operation


def test_operation_catalog():
    operations = describe_operations()
    assert {op["name"] for op in operations} == {
        "source.list",
        "source.read",
        "source.document_context",
        "source.page_text",
        "source.page_images",
        "source.video_frames",
        "source.transcript",
        "recording.extract_frames",
        "recording.dedup_frames",
        "recording.describe_frames",
        "recording.extract_audio",
        "recording.transcribe",
        "recording.import_subtitles",
        "slides.render_pages",
        "slides.describe_pages",
        "slides.extract_text",
        "artifact.list",
        "artifact.get",
        "artifact.history",
        "artifact.diff",
        "artifact.validate",
        "artifact.submit",
        "artifact.score",
        "goal.get",
        "recipe.get",
        "checkpoint.list",
        "checkpoint.rewind",
        "proposal.list",
        "proposal.get",
        "job.start",
        "job.get",
        "job.cancel",
        "job.retry_images",
        "note.build_source_index",
        "note.outline_skeleton",
        "note.chapter_skeleton",
        "note.merge",
        "note.render_check",
        "note.repair_block",
        "note.enrich",
        "note.plan_outline",
        "note.write_chapter",
        "note.propose_edit",
        "note.apply_edit",
        "knowledge.create",
        "knowledge.decide_suggestion",
        "knowledge.explain",
        "knowledge.restore_explanation",
        "knowledge.update",
        "knowledge.get",
        "knowledge.list",
        "knowledge.match",
        "knowledge.record_answer",
        "knowledge.suggest_from_note",
        "knowledge.bulk_update",
        "knowledge.delete",
        "knowledge.restore",
        "knowledge.merge",
        "knowledge.undo",
        "knowledge.export",
        "knowledge.list_answers",
        "knowledge.void_answer",
        "settings.get_suggested_prompts",
        "settings.save_suggested_prompts",
        "progress.get",
        "progress.get_paper",
        "progress.report_paper_reading",
        "paper.reorder",
        "paper.list_folders",
        "paper.create_folder",
        "paper.update_folder",
        "paper.reorder_folders",
        "paper.delete_folder",
        "paper.move",
        "paper.parse_layout",
        "paper.translate_blocks",
        "plugin_document.list",
        "plugin_document.get",
        "plugin_document.history",
        "plugin_document.export",
        "plugin_document.put",
        "plugin_document.rewind",
        "plugin_document.delete",
        "plugin.list",
        "plugin.set_enabled",
        "plugin.retry_events",
        "model.invoke",
        "agent.start",
        "agent.get",
        "agent.cancel",
    }
    for op in operations:
        json.dumps(op["input_schema"])
        json.dumps(op["output_schema"])
        if op["side_effect"] == "read":
            assert op["undo"] == "none"


@pytest.mark.parametrize(
    ("name", "scope", "payload"),
    [
        ("settings.save_suggested_prompts", "settings:write", {"base_version": 0}),
        ("paper.reorder", "papers:write", {"task_ids": []}),
        ("progress.report_paper_reading", "progress:write", {"paper_id": "paper", "furthest_fraction": 0.5}),
    ],
)
def test_account_and_paper_writes_require_write_tier_and_scope(name, scope, payload):
    user = CurrentUser(clerk_user_id="owner", username="owner", role="user")
    for caller in (
        OperationCaller(user, frozenset({scope}), write_tier="read"),
        OperationCaller(user, frozenset()),
    ):
        with pytest.raises(OperationError) as error:
            execute_operation(name, payload, caller)
        assert (error.value.status_code, error.value.code) == (403, "forbidden")
