"""Render checks and targeted repairs use the same block ids and citations."""

import hashlib
import shutil
from unittest.mock import Mock, patch
from uuid import uuid4

import pytest

from app.auth.dependencies import CurrentUser
from app.kernel.artifact_legacy import record_note_final
from app.kernel.artifacts import (
    get_artifact_store,
    record_json_artifact,
    record_text_artifact,
    workspace_for_task_folder,
)
from app.kernel.operations import OperationCaller, OperationError, execute_operation
from app.note_generation import render_operations
from app.note_generation.chaptered import recipe as chaptered_recipe
from app.note_generation.chaptered import render_check
from app.shared.agents_bridge import RENDER_CHECK_CLI_PATH, AgentBridgeError
from app.shared.path_helper import UniversalFileHandler
from tests.conftest import UNIFIED_TEST_USER, UNIFIED_TEST_USER_CLERK_ID
from tests.note_generation.test_render_check import BROKEN, FIXED, FakeAgent, _run_recipe_repair

needs_node = pytest.mark.skipif(
    shutil.which("node") is None or not RENDER_CHECK_CLI_PATH.exists(),
    reason="Node render check CLI is not available in this runtime",
)


@needs_node
def test_no_fallback_restores_only_unsuccessful_edits(tmp_path):
    markdown = f"{BROKEN}\n\n{BROKEN}\n"
    agent = FakeAgent({"b1": FIXED, "b2": "Still $bad"})
    result, _run = _run_recipe_repair(
        tmp_path,
        markdown,
        agent_stream=agent.stream,
        repair=chaptered_recipe.RepairScope(block_ids=("b1", "b2"), fallback=False, snapshots=False),
    )
    assert result.markdown == f"{FIXED}\n\n{BROKEN}\n"
    stats = result.stats
    assert (stats.repaired_blocks, stats.fallback_blocks, stats.issues_after) == (1, 0, 1)


@needs_node
def test_unknown_block_prevents_any_agent_call():
    agent = Mock()
    with pytest.raises(render_check.UnknownBlock, match="b9"):
        render_check.repair_with_ask(BROKEN, None, round_fn=agent, block_ids=["b1", "b9"])
    agent.assert_not_called()


@pytest.fixture
def note(data_tmp_path):
    folder = data_tmp_path / uuid4().hex
    folder.mkdir()
    return folder


def _call(note, *, user=None, scope="notes:read", **params):
    owner = CurrentUser(username=note.parent.parent.name, clerk_user_id=UNIFIED_TEST_USER_CLERK_ID, role="user")
    caller = OperationCaller(user or owner, frozenset({scope}))
    return execute_operation("note.render_check", {"task_id": note.name, **params}, caller)


@needs_node
def test_report_pins_version_and_leaves_note_and_artifacts_untouched(note):
    folder = str(note)
    markdown = f"# Note\n\n{BROKEN} *slides-[deadbeef_004]\n\n*slides-[deadbeef_001] *frames-[00:05]\n"
    body = note / "note.md"
    assert UniversalFileHandler.write_file(str(body), markdown)
    final = record_note_final(folder, markdown, file_name=body.name)
    record_json_artifact(folder, "slides.page_analysis", "deck", {"pages": {"deadbeef_001": "One"}}, schema_version=0)
    record_json_artifact(folder, "recording.page_analysis", "frames", {"frame_00_05": "Frame"})
    store = get_artifact_store()
    workspace = workspace_for_task_folder(folder)

    def versions():
        return {a.id for head in store.list_heads(workspace) for a in store.history(workspace, head.kind, head.key)}

    before = versions()
    checkpoints = store.list_workspace_checkpoints(workspace)
    report = _call(note)
    assert report.source.model_dump() == {
        "kind": "note.final",
        "key": "note",
        "version": final.version,
        "sha256": hashlib.sha256(markdown.encode()).hexdigest(),
    }
    assert (report.block_count, report.issue_count) == (3, 2)
    (block,) = report.blocks
    assert (block.id, block.text) == ("b2", f"{BROKEN} *slides-[deadbeef_004]")
    assert [(i.kind, i.source) for i in block.issues] == [
        ("katex", r"$\frac{a}{$"),
        ("invalid_slide", "*slides-[deadbeef_004]"),
    ]
    assert all(i.message for i in block.issues)
    assert _call(note, source=report.source.model_dump()) == report
    assert versions() == before
    assert store.list_workspace_checkpoints(workspace) == checkpoints
    assert body.read_bytes() == markdown.encode()


def _assert_unregistered(note):
    store = get_artifact_store()
    workspace = workspace_for_task_folder(str(note))
    assert not store.list_heads(workspace)
    assert not store.list_artifacts([workspace])
    assert not store.list_workspace_checkpoints(workspace)


@needs_node
def test_legacy_note_without_sources_checks_structure_only(note):
    body = note / "note.md"
    markdown = "See *slides-[missing].\n\n~~~py\nprint(1)\n"
    assert UniversalFileHandler.write_file(str(body), markdown)
    _assert_unregistered(note)
    report = _call(note)
    assert report.source.kind == "note.final"
    assert report.source.version == 0
    assert report.source.sha256 == hashlib.sha256(markdown.encode()).hexdigest()
    assert (report.block_count, report.issue_count) == (2, 1)
    assert report.blocks[0].issues[0].kind == "unclosed_fence"
    assert _call(note) == report
    _assert_unregistered(note)
    assert body.read_bytes() == markdown.encode()


@needs_node
def test_legacy_citations_match_registered_sources_without_writing(note):
    markdown = "课件 *slides-[deadbeef_001] *slides-[deadbeef_002]\n\n*frames-[00:01] *frames-[00:02]"
    assert UniversalFileHandler.write_file(str(note / "note.md"), markdown)
    assert UniversalFileHandler.write_file(str(note / "slides_img" / "all_pages.json"), '{"deadbeef_001": "One"}')
    assert UniversalFileHandler.write_file(str(note / "frames" / "all_pages.json"), '{"frame_00_01": "First"}')
    assert UniversalFileHandler.write_file(str(note / "transcription.txt"), "Hello")
    _assert_unregistered(note)
    report = _call(note)
    _assert_unregistered(note)
    assert [issue.source for block in report.blocks for issue in block.issues] == [
        "*slides-[deadbeef_002]",
        "*frames-[00:02]",
    ]
    render_operations.load_note_sources(str(note))
    registered = _call(note)
    assert registered.source.version > 0
    assert registered.blocks == report.blocks


@needs_node
def test_merged_version_and_repair_keys(note):
    folder = str(note)
    first = record_text_artifact(folder, "note.merged", "note", BROKEN)
    head = record_text_artifact(folder, "note.merged", "note", FIXED)
    record_text_artifact(folder, "note.repair", "blocks", FIXED)
    record_text_artifact(folder, "note.repair", "round_01", BROKEN)
    old = _call(note, source={"kind": "note.merged", "version": first.version})
    assert old.source.version == first.version
    assert old.blocks[0].text == BROKEN
    current = _call(note, source={"kind": "note.merged"})
    assert current.source.version == head.version
    assert (current.block_count, current.issue_count, current.blocks) == (1, 0, [])
    assert _call(note, source={"kind": "note.repair"}).source.key == "blocks"
    assert _call(note, source={"kind": "note.repair", "key": "round_01"}).blocks == old.blocks


def test_scope_ownership_source_and_version_validation(note):
    record_note_final(str(note), BROKEN, file_name="note.md")
    other = CurrentUser(username=UNIFIED_TEST_USER, clerk_user_id="other", role="user")
    for params, status in [
        ({"scope": "notes:write"}, 403),
        ({"user": other}, 404),
        ({"source": {"kind": "note.chapter"}}, 422),
        ({"source": {"kind": "note.final", "version": 0}}, 422),
        ({"source": {"kind": "note.final", "version": 99}}, 404),
        ({"source": {"kind": "note.repair"}}, 404),
    ]:
        with pytest.raises(OperationError) as error:
            _call(note, **params)
        assert error.value.status_code == status


def test_html_note_is_rejected(note):
    record_note_final(str(note), "<p>Example</p>", file_name="note.html")
    with pytest.raises(OperationError, match="Markdown") as error:
        _call(note)
    assert error.value.status_code == 409


def test_renderer_failure_is_unavailable(note):
    record_note_final(str(note), FIXED, file_name="note.md")
    with patch.object(render_operations, "check_markdown", side_effect=AgentBridgeError("CLI failed")):
        with pytest.raises(OperationError) as error:
            _call(note)
    assert (error.value.status_code, error.value.code) == (503, "unavailable")
