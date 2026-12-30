"""Deterministic note operations preserve input versions and share pipeline results."""

from unittest.mock import patch
from uuid import uuid4

import pytest

from app.auth.dependencies import CurrentUser
from app.kernel import recipe_runner
from app.kernel.artifacts import (
    get_artifact_store,
    input_lineage_of,
    record_json_artifact,
    record_text_artifact,
    workspace_for_task_folder,
)
from app.kernel.operations import OperationCaller, OperationError, execute_operation
from app.note_generation import step_inputs, step_operations
from app.note_generation.chaptered import pipeline
from app.note_generation.chaptered.models import Chapter, Outline, SectionSkeleton
from app.note_generation.chaptered.outline import (
    chapter_skeleton,
    deterministic_outline,
    outline_skeleton,
    repair_outline_with_report,
)
from app.note_generation.chaptered.source_index import index_sources
from app.notes.trash_store import get_trash_store
from app.shared.path_helper import StorageWriteError
from tests.conftest import UNIFIED_TEST_USER, UNIFIED_TEST_USER_CLERK_ID
from tests.note_generation.test_chaptered_writer import FakeAgent


@pytest.fixture
def note(data_tmp_path):
    folder = data_tmp_path / uuid4().hex
    folder.mkdir()
    (folder / "pdf_manifest.json").write_text("{}")
    return folder


def _owner(note):
    return CurrentUser(username=note.parent.parent.name, clerk_user_id=UNIFIED_TEST_USER_CLERK_ID, role="user")


def _call(note, name, **params):
    return execute_operation(name, {"task_id": note.name, **params}, OperationCaller.session(_owner(note)))


def _save_outline(note, count=1):
    outline = Outline(
        lecture_title="Lecture",
        summary="Introduction",
        chapters=[
            Chapter(id=i, title=f"Part {i}", summary="", slide_keys=[f"p{i}"], max_chars=2000)
            for i in range(1, count + 1)
        ],
    )
    return outline, record_json_artifact(str(note), "note.outline", "outline", outline.model_dump(mode="json"))


def _head(note, result, name, kind, key, *inputs):
    workspace = workspace_for_task_folder(str(note))
    head = get_artifact_store().head(workspace, kind, key)
    assert result.artifact == step_operations.StepArtifact(
        workspace=workspace, kind=kind, key=key, version=head.version
    )
    assert head.schema_version == 1
    assert head.producer == f"operation:{name}"
    assert head.input_lineage == input_lineage_of(*inputs)
    return head


def test_source_steps_reuse_heads_until_source_changes(note):
    _, outline = _save_outline(note)
    store = get_artifact_store()
    for version, text in enumerate(("# Topic", "# Revised"), start=1):
        source = record_json_artifact(str(note), "slides.page_analysis", "deck", {"p1": text})
        index = _call(note, "note.build_source_index")
        assert index.index.task_folder == note.name
        assert index.index.items[0].preview == text
        assert index == _call(note, "note.build_source_index")
        head = _head(note, index, "note.build_source_index", "note.source_index", "source_index", source)
        assert store.read_json(head)["items"] == index.index.model_dump(mode="json")["items"]

        plan = _call(note, "note.outline_skeleton")
        assert plan.outline == outline_skeleton(index.index)
        assert plan == _call(note, "note.outline_skeleton")
        head = _head(note, plan, "note.outline_skeleton", "note.outline.skeleton", "outline", source)
        assert store.read_json(head) == plan.outline.model_dump(mode="json")

        chapter = _call(note, "note.chapter_skeleton", chapter_id=1)
        assert chapter.chapter.title == "Part 1"
        assert chapter.chapter.sections == [SectionSkeleton(slide_keys=["p1"])]
        assert chapter == _call(note, "note.chapter_skeleton", chapter_id=1)
        head = _head(note, chapter, "note.chapter_skeleton", "note.chapter.skeleton", "ch_01", outline, source)
        assert store.read_json(head) == chapter.chapter.model_dump(mode="json")
        assert [r.artifact.version for r in (index, plan, chapter)] == [version] * 3


def test_merge_matches_pipeline_and_flags_old_and_unknown_outline_versions(note, tmp_path):
    folder = str(note)
    _, old = _save_outline(note, 3)
    outline, current = _save_outline(note, 3)
    bodies = {1: "## Part 1\n" r"\(x\)", 2: "## Part 2\nSee [[ch:1]]", 3: "## Part 3\nDone"}
    heads = [
        record_text_artifact(folder, "note.chapter", f"ch_{i:02d}", bodies[i], input_lineage=input_lineage_of(source))
        for i, source in enumerate((current, old, None), start=1)
    ]
    record_text_artifact(folder, "note.chapter", "ch_04", "Unused")
    merged = _call(note, "note.merge")
    assert merged == _call(note, "note.merge")
    assert merged.stale_chapters == [2, 3]
    assert merged.report == {"dropped_citations": 0, "resolved_refs": 1, "dropped_refs": 0}
    head = _head(note, merged, "note.merge", "note.merged", "note", current, *heads)
    assert head.content_ref["media_type"] == "text/markdown"
    store = get_artifact_store()
    assert store.read_text(head) == merged.markdown
    assert store.head(head.workspace, "note.final", "note") is None
    assert not (note / "note.md").exists()
    agent = FakeAgent({chapter.title: [bodies[chapter.id]] for chapter in outline.chapters})
    with (
        patch.object(recipe_runner.RecipeRun, "agent_env", return_value={}),
        patch.object(recipe_runner, "run_agent_stream", agent.stream),
    ):
        expected, _ = pipeline.generate_chaptered_note(str(tmp_path), outline=outline, retry_wait=0)
    assert merged.markdown == expected
    assert expected == "# Lecture\n\n## Part 1\n$x$\n\n## Part 2\nSee [Part 1](#part-1)\n\n## Part 3\nDone\n"
    record_text_artifact(folder, "note.chapter", "ch_02", bodies[2], input_lineage=input_lineage_of(current))
    refreshed = _call(note, "note.merge")
    assert refreshed.markdown == merged.markdown
    assert refreshed.stale_chapters == [3]
    assert refreshed.artifact.version == head.version + 1


@pytest.mark.parametrize(
    "name", ["note.build_source_index", "note.outline_skeleton", "note.chapter_skeleton", "note.merge"]
)
def test_note_visibility_and_write_scope(note, name):
    payload = {"task_id": note.name}
    if name == "note.chapter_skeleton":
        payload["chapter_id"] = 1
    owner = _owner(note)
    other = CurrentUser(username=UNIFIED_TEST_USER, clerk_user_id="other", role="user")

    def denied(caller, status):
        with pytest.raises(OperationError) as exc:
            execute_operation(name, payload, caller)
        assert exc.value.status_code == status

    denied(OperationCaller(owner, frozenset({"notes:read"})), 403)
    denied(OperationCaller.session(other), 404)
    with patch.object(step_inputs, "paper_document_ids", return_value={note.name}):
        denied(OperationCaller.session(owner), 404)
    assert get_trash_store().trash(owner.clerk_user_id, "note", note.name)
    denied(OperationCaller.session(owner), 404)


def test_invalid_chapter_and_missing_inputs(note):
    def fails(name, status, message, **params):
        with pytest.raises(OperationError, match=message) as exc:
            _call(note, name, **params)
        assert exc.value.status_code == status

    fails("note.build_source_index", 409, "No note sources")
    fails("note.outline_skeleton", 409, "No note sources")
    fails("note.chapter_skeleton", 422, "Invalid input", chapter_id=0)
    fails("note.chapter_skeleton", 409, "note.plan_outline", chapter_id=1)
    fails("note.merge", 409, "note.plan_outline")
    _save_outline(note, 3)
    fails("note.chapter_skeleton", 404, "Chapter 4", chapter_id=4)
    fails("note.chapter_skeleton", 409, "No note sources", chapter_id=1)
    record_text_artifact(str(note), "note.chapter", "ch_02", "Body")
    record_text_artifact(str(note), "note.chapter", "ch_03", "  ")
    fails("note.merge", 409, "1, 3")


def test_failed_write_keeps_previous_head_and_retry_succeeds(note):
    folder = str(note)
    record_json_artifact(folder, "slides.page_analysis", "deck", {"p1": "First"})
    previous = _call(note, "note.build_source_index").artifact
    record_json_artifact(folder, "slides.page_analysis", "deck", {"p1": "Revised"})
    store = get_artifact_store()
    with (
        patch.object(store, "put_json", side_effect=StorageWriteError("Write failed")),
        pytest.raises(OperationError) as exc,
    ):
        _call(note, "note.build_source_index")
    assert exc.value.status_code == 503
    assert store.head(previous.workspace, previous.kind, previous.key).version == previous.version
    result = _call(note, "note.build_source_index")
    assert result.artifact.version == previous.version + 1
    assert result.index.items[0].preview == "Revised"


def test_outline_skeleton_matches_repaired_boundaries():
    index = index_sources("lecture", {f"p{i}": f"Unit {i // 7}" for i in range(25)}, {"frame_30_00": "End"}, [])
    expected, _ = repair_outline_with_report(deterministic_outline(index), index)
    actual = outline_skeleton(index)
    assert actual.lecture_title == actual.summary == ""
    assert actual.glossary == []
    assert actual.skipped_keys == expected.skipped_keys
    assert len(actual.chapters) > 1
    for chapter, boundary in zip(actual.chapters, expected.chapters, strict=True):
        assert chapter == boundary.model_copy(update={"title": "", "summary": "", "refers_to": []})


def test_sections_cover_pages_once_and_assign_boundary_frames():
    slides = {"a": "Part A", "b": " partA ", "c": "", "d": "", "e": "PART A"}
    frames = {f"frame_00_{t:02d}": "Frame" for t in (0, 5, 24, 25, 35, 55, 56)}
    index = index_sources("lecture", slides, frames, [])
    chapter = Chapter(id=2, title="Unit", summary="", slide_keys=list(slides), time_range=(5, 55), max_chars=3000)
    result = chapter_skeleton(chapter, index)
    assert (result.chapter_id, result.title, result.time_range, result.max_chars) == (2, "Unit", (5, 55), 3000)
    assert [s.slide_keys for s in result.sections] == [["a", "b"], ["c"], ["d"], ["e"]]
    assert [s.time_range for s in result.sections] == [(5, 25), (25, 35), (35, 45), (45, 55)]
    assert [s.frame_keys for s in result.sections] == [
        ["frame_00_05", "frame_00_24"],
        ["frame_00_25"],
        ["frame_00_35"],
        [],
    ]
    ending = index_sources("lecture", slides, {k: v for k, v in frames.items() if k != "frame_00_56"}, [])
    assert chapter_skeleton(chapter, ending).sections[-1].frame_keys == ["frame_00_55"]
    assert all(s.body == "" for s in result.sections)


def test_recording_and_transcript_only_sections():
    chapter = Chapter(id=1, title="Unit", summary="", time_range=(5, 55), max_chars=2000)
    frames = {"frame_00_10": "A", "frame_00_12": " a ", "frame_00_30": "B", "frame_00_56": "C"}
    index = index_sources("lecture", {}, frames, [])
    assert chapter_skeleton(chapter, index).sections == [
        SectionSkeleton(frame_keys=["frame_00_10", "frame_00_12"], time_range=(5, 30)),
        SectionSkeleton(frame_keys=["frame_00_30"], time_range=(30, 55)),
    ]
    empty = index_sources("lecture", {}, {}, [])
    assert chapter_skeleton(chapter, empty).sections == [SectionSkeleton(time_range=(5, 55))]
