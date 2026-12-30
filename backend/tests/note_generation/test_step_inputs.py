"""Note steps consume artifact heads and share pipeline inputs and checkpoints."""

import json
from unittest.mock import patch
from uuid import uuid4

import pytest

from app.auth.dependencies import CurrentUser
from app.kernel.artifacts import (
    artifact_ref,
    get_artifact_store,
    input_lineage_of,
    record_json_artifact,
    record_text_artifact,
    workspace_for_task_folder,
)
from app.kernel.operations import OperationError
from app.kernel.pending_outputs import Output, pending_outputs, register_outputs
from app.note_generation import step_inputs
from app.note_generation.chaptered import pipeline, writer
from app.note_generation.chaptered.models import Chapter, ChapterResult, Outline, Usage
from app.note_generation.chaptered.source_index import build_source_index, load_source_texts
from app.note_generation.step_inputs import (
    load_chapter_heads,
    load_note_sources,
    load_outline_head,
    resolve_note_folder,
)
from app.notes.trash_store import get_trash_store
from app.shared.path_helper import StorageReadError
from tests.conftest import UNIFIED_TEST_USER, UNIFIED_TEST_USER_CLERK_ID


def _pages(folder, pages):
    folder.mkdir()
    (folder / "all_pages.json").write_text(json.dumps({k: {"detailed_markdown": v} for k, v in pages.items()}))


@pytest.fixture
def pdf_folder(tmp_path):
    manifest = {"bbbb1111": {"aliases": ["cccc2222"]}, "aaaa0000": {}}
    (tmp_path / "pdf_manifest.json").write_text(json.dumps(manifest))
    return str(tmp_path)


@pytest.fixture
def slides(tmp_path, pdf_folder):
    _pages(tmp_path / "slides_img", {"bbbb1111_2": "# Intro", "bbbb1111_10": "Details", "aaaa0000_001": "End"})
    return pdf_folder


@pytest.fixture
def recording(tmp_path):
    _pages(tmp_path / "frames", {"frame_100_30": "# Late", "frame_20_00": "Early"})
    (tmp_path / "transcription.vtt").write_text("WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nHello\n")
    return str(tmp_path)


@pytest.mark.parametrize("source", ["slides", "recording"])
def test_legacy_first_read_matches_file_index_and_hash(request, source):
    folder = request.getfixturevalue(source)
    workspace = workspace_for_task_folder(folder)
    store = get_artifact_store()
    assert not store.list_heads(workspace)
    preview = load_note_sources(folder, register=False)
    assert not preview.artifacts
    assert not store.list_heads(workspace)
    assert not store.list_workspace_checkpoints(workspace)
    sources = load_note_sources(folder)
    assert len(sources.artifacts) == (1 if source == "slides" else 2)
    for artifact in sources.artifacts:
        assert artifact.schema_version == 1
        assert artifact == store.head(workspace, artifact.kind, artifact.key)
    assert sources.lineage == input_lineage_of(*sources.artifacts)
    assert sources.texts == load_source_texts(folder)
    if source == "recording":
        assert sources.transcript[0].text == "Hello"
        assert sources.transcript[0].end == 3
    else:
        assert sources.texts["cccc2222_2"] == "# Intro"
    index = sources.index(folder)
    assert preview.index(folder) == index
    expected = build_source_index(folder)
    assert index == expected
    args = ("model", "medium", "中文", None)
    assert pipeline.outline_input_sha256(index, *args) == pipeline.outline_input_sha256(expected, *args)


def test_read_only_sources_prefer_heads_and_fill_missing_kinds_from_files(recording):
    head = record_json_artifact(
        recording,
        "recording.page_analysis",
        "all_pages",
        {"pages": {"frame_00_01": {"text": "Head"}}},
        schema_version=0,
    )
    sources = load_note_sources(recording, register=False)
    assert sources.artifacts == (head,)
    assert sources.frames == {"frame_00_01": "Head"}
    assert sources.transcript[0].text == "Hello"
    assert get_artifact_store().list_heads(head.workspace) == [head]


def test_alias_sort_preserves_unlisted_keys_and_uses_head(pdf_folder):
    pages = {"page_003": "D", "aaaa0000_1": "B", "00000000_9": "C", "cccc2222_2": "A"}
    head = record_json_artifact(pdf_folder, "slides.page_analysis", "deck", pages)
    sources = load_note_sources(pdf_folder)
    assert sources.artifacts == (head,)
    assert list(sources.slides.values()) == ["A", "B", "C", "D"]


def test_missing_sources_and_unreadable_head(tmp_path):
    folder = str(tmp_path)
    with pytest.raises(OperationError, match="parse slides or a recording first") as error:
        load_note_sources(folder)
    assert error.value.status_code == 409
    record_json_artifact(folder, "slides.page_analysis", "all_pages", {"page_001": "A"})
    with patch.object(get_artifact_store(), "read_json", return_value=None), pytest.raises(StorageReadError):
        load_note_sources(folder)


def test_note_folder_before_generation_and_hidden_notes(data_tmp_path):
    user = CurrentUser(username=data_tmp_path.parent.name, clerk_user_id=UNIFIED_TEST_USER_CLERK_ID, role="user")
    other = CurrentUser(username=UNIFIED_TEST_USER, clerk_user_id="other", role="user")
    task_id = uuid4().hex
    folder = data_tmp_path / task_id
    folder.mkdir()
    (folder / "transcription.txt").write_text("Ready")
    assert resolve_note_folder(user, task_id) == str(folder.resolve())

    def hidden(caller, identifier):
        with pytest.raises(OperationError) as error:
            resolve_note_folder(caller, identifier)
        assert (error.value.status_code, error.value.detail) == (404, "Note not found")

    hidden(other, task_id)
    hidden(other, str(folder))
    with patch.object(step_inputs, "paper_document_ids", return_value={task_id}):
        hidden(user, task_id)
    assert get_trash_store().trash(user.clerk_user_id, "note", task_id)
    hidden(user, task_id)
    hidden(user, f" {task_id} ")


def test_outline_absent_or_invalid(tmp_path):
    folder = str(tmp_path)
    for payload in (None, {"chapters": [{}]}):
        if payload is not None:
            record_json_artifact(folder, "note.outline", "outline", payload)
        with pytest.raises(OperationError, match="note.plan_outline") as error:
            load_outline_head(folder)
        assert error.value.status_code == 409


def test_explicit_lineage_pins_sources_and_saved_index(slides):
    sources = load_note_sources(slides)
    chapter = Chapter(id=1, title="A", summary="Intro", max_chars=5000)
    plan = pipeline.OutlinePlan(
        sources.index(slides),
        sources.texts,
        Outline(lecture_title="L", summary="S", chapters=[chapter]),
        Usage(),
        False,
    )
    record_json_artifact(slides, "slides.page_analysis", "all_pages", {"page_001": "Changed"})
    lineage = {**sources.lineage, "task": "generation"}
    saved = pipeline.save_outline_plan(slides, plan, lineage=lineage)
    index = get_artifact_store().head(workspace_for_task_folder(slides), "note.source_index", "source_index")
    assert index.input_lineage == lineage
    assert saved.input_lineage == {**lineage, "inputs": [*sources.lineage["inputs"], artifact_ref(index)]}
    assert load_outline_head(slides) == (plan.outline, saved)

    result = ChapterResult(chapter_id=1, model="m", status="done", input_sha256="hash")
    record_text_artifact(slides, "note.chapter", "other", "Ignore")
    for inputs in ({}, input_lineage_of(saved, index)):
        head = writer.save_chapter(slides, "## A", result, chapter=chapter, lineage=inputs)
        assert head.input_lineage == inputs
        assert load_chapter_heads(slides) == {1: ("## A", head)}


def test_only_pipeline_writes_parts_when_registration_fails(slides, tmp_path):
    chapter = Chapter(id=1, title="A", summary="Intro", max_chars=5000)
    plan = pipeline.plan_reviewed_outline(
        slides, Outline(lecture_title="L", summary="S", chapters=[chapter]), model="m"
    )
    result = ChapterResult(chapter_id=1, model="m", status="done", input_sha256="hash")
    parts = tmp_path / "note_parts"
    with patch.object(get_artifact_store(), "put_json", side_effect=OSError("index down")):
        with pytest.raises(OSError, match="index down"):
            pipeline.save_outline_plan(slides, plan, lineage={})
        assert not list(parts.glob("*.json"))
        assert pipeline.save_outline_plan(slides, plan) is None
    with patch.object(get_artifact_store(), "put_text", side_effect=OSError("chapter down")):
        with pytest.raises(OSError, match="chapter down"):
            writer.save_chapter(slides, "## A", result, chapter=chapter, lineage={})
        assert not list(parts.glob("ch_01.*"))
        assert writer.save_chapter(slides, "## A", result, chapter=chapter) is None
    assert Outline.model_validate_json((parts / "outline.json").read_text()) == plan.outline
    assert (parts / "ch_01.md").read_text() == "## A"


@pytest.mark.parametrize(
    "kind,key,content,read",
    [
        ("slides.page_analysis", "all_pages", {"page_001": {"markdown": "NEW"}}, lambda s: s.slides["page_001"]),
        ("recording.page_analysis", "all_pages", {"frame_00_01": "NEW"}, lambda s: s.frames["frame_00_01"]),
        ("recording.transcript", "transcript", {"format": "txt", "content": "NEW"}, lambda s: s.transcript_content),
    ],
)
def test_pending_source_overrides_old_head_without_preview_writes(tmp_path, kind, key, content, read):
    folder = str(tmp_path)
    old = record_json_artifact(folder, kind, key, json.loads(json.dumps(content).replace("NEW", "OLD")))
    output = Output(kind, key, content, producer="recipe:test")
    store = get_artifact_store()
    with patch.object(store, "put_json", side_effect=OSError("index unavailable")):
        assert register_outputs(folder, output) == [None]
    before = store.list_workspace_checkpoints(old.workspace)
    with (
        patch.object(step_inputs.UniversalFileHandler, "write_file", side_effect=AssertionError),
        patch.object(step_inputs.UniversalFileHandler, "remove", side_effect=AssertionError),
    ):
        preview = load_note_sources(folder, register=False)
    assert read(preview) == "NEW"
    assert not preview.artifacts
    assert store.list_workspace_checkpoints(old.workspace) == before
    assert pending_outputs(folder, kind) == {key: output}
    saved = load_note_sources(folder)
    assert read(saved) == "NEW"
    assert saved.artifacts[0].version == old.version + 1
    assert pending_outputs(folder, kind) == {}


@pytest.mark.parametrize("load_first", [load_outline_head, load_chapter_heads])
def test_note_parts_replay_before_head_reads_even_after_legacy_source_scan(slides, tmp_path, load_first):
    outline = Outline(lecture_title="NEW", summary="S", chapters=[Chapter(id=1, title="A", summary="B", max_chars=10)])
    plan = Output("note.outline", "outline", outline.model_dump(mode="json"), producer="recipe:notegen")
    chapter = Output(
        "note.chapter",
        "ch_01",
        "## NEW",
        media_type="text/markdown",
        producer="recipe:notegen",
        inputs=((plan.kind, plan.key),),
    )
    parts = tmp_path / "note_parts"
    parts.mkdir()
    (parts / "outline.json").write_text(outline.model_dump_json())
    (parts / "ch_01.md").write_text(chapter.content)
    store = get_artifact_store()
    with patch.object(store, "put_json", side_effect=OSError("index unavailable")):
        assert register_outputs(slides, plan, chapter) == [None, None]
    load_note_sources(slides)
    load_first(slides)
    saved, head = load_outline_head(slides)
    markdown, body = load_chapter_heads(slides)[1]
    assert saved == outline and markdown == chapter.content
    assert (head.producer, body.producer) == (plan.producer, chapter.producer)
    assert body.input_lineage == input_lineage_of(head)
