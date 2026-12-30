"""Staleness detection for artifact heads and lineage refresh on re-registration."""

from __future__ import annotations

import hashlib
from pathlib import Path

import pytest
from sqlalchemy import text

from app.core.config import settings
from app.core.db import engine
from app.document_parsing.sidenote_handler import record_slide_page_analysis
from app.document_parsing.transcript_pipeline import _record_transcript
from app.kernel.artifact_legacy import (
    record_frame_files,
    record_frame_lists,
    record_slide_pages,
    register_source_artifacts,
)
from app.kernel.artifacts import (
    artifact_ref,
    get_artifact_store,
    head_inputs,
    read_json_artifact,
    record_json_artifacts,
    stale_artifacts,
    workspace_for_path,
)
from app.persistence import artifacts as data_api_artifacts
from tests.notes.data_api_scratch import scratch_database

pytestmark = pytest.mark.skipif(engine.dialect.name != "postgresql", reason="artifact tests run on PostgreSQL")


def _clean_sql():
    with engine.begin() as connection:
        connection.execute(text("TRUNCATE artifacts, artifact_heads CASCADE"))


@pytest.fixture(scope="module")
def data_api_database():
    with scratch_database("test_artifact_staleness_data_api", "artifacts, artifact_heads") as database:
        yield database


@pytest.fixture(params=["sqlalchemy", "data_api"])
def store(request, monkeypatch):
    if request.param == "sqlalchemy":
        monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "sqlalchemy")
        _clean_sql()
        yield get_artifact_store()
        _clean_sql()
        return
    monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "data_api")
    database = request.getfixturevalue("data_api_database")
    database.reset()
    monkeypatch.setattr(data_api_artifacts, "_database", lambda: database)
    yield get_artifact_store()


@pytest.fixture
def task_workspace(tmp_path):
    folder = tmp_path / "users" / "alice" / "tasks" / "task-1"
    folder.mkdir(parents=True)
    return str(folder), workspace_for_path(str(folder))


def _sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _register_source_artifact(task_folder: str, kind: str, key: str, *, path=None, filename=None, size=None, sha256=None):
    relative = path or filename or key
    name = filename or Path(relative).name
    return register_source_artifacts(
        task_folder,
        [{"kind": kind, "key": key, "path": relative, "filename": name, "size": size, "sha256": sha256}],
    )[0]


def _register_slides_source(folder: str, content: bytes):
    (Path(folder) / "deck.pdf").write_bytes(content)
    return _register_source_artifact(
        folder,
        "source.slides",
        "deck.pdf",
        path="deck.pdf",
        filename="deck.pdf",
        size=len(content),
        sha256=_sha(content),
    )


def _record_slide_chain(folder: str):
    slides = Path(folder) / "slides_img"
    slides.mkdir(exist_ok=True)
    (slides / "page_001.png").write_bytes(b"page-1")
    pages = record_slide_pages(folder)
    analysis = record_slide_page_analysis(folder, {"page_001": {"detailed_markdown": "page 1"}})
    return pages, analysis


def test_staleness_follows_source_slides_head(store, task_workspace):
    folder, workspace = task_workspace
    _register_slides_source(folder, b"%PDF-1.4 first")
    _record_slide_chain(folder)

    assert stale_artifacts(folder) == set()
    assert stale_artifacts(folder, "slides.page_analysis") == set()

    _register_slides_source(folder, b"%PDF-1.4 second")
    stale = stale_artifacts(folder)
    assert ("slides.page_analysis", "all_pages") in stale
    assert ("slides.pages", "page_001") in stale

    _register_slides_source(folder, b"%PDF-1.4 first")
    assert stale_artifacts(folder) == set()

    retired = store.supersede_head(workspace, "source.slides", "deck.pdf")
    assert retired is not None
    assert ("slides.page_analysis", "all_pages") in stale_artifacts(folder)
    assert ("slides.pages", "page_001") in stale_artifacts(folder)


def test_expired_analysis_reuses_head_only_when_not_stale(store, task_workspace):
    folder, workspace = task_workspace
    _register_slides_source(folder, b"%PDF-1.4 first")
    _record_slide_chain(folder)

    first = store.head(workspace, "slides.page_analysis", "all_pages")
    assert first is not None
    same = record_slide_page_analysis(folder, {"page_001": {"detailed_markdown": "page 1"}})
    assert same.id == first.id
    assert same.version == first.version

    _register_slides_source(folder, b"%PDF-1.4 second")
    assert ("slides.page_analysis", "all_pages") in stale_artifacts(folder)

    refreshed = record_slide_page_analysis(folder, {"page_001": {"detailed_markdown": "page 1"}})
    assert refreshed.version == first.version + 1
    assert stale_artifacts(folder, "slides.page_analysis") == set()
    source_head = store.head(workspace, "source.slides", "deck.pdf")
    assert source_head is not None
    source_inputs = [
        entry
        for entry in refreshed.input_lineage["inputs"]
        if (entry["kind"], entry["key"]) == ("source.slides", "deck.pdf")
    ]
    assert source_inputs == [artifact_ref(source_head)]


def test_batch_recorders_refresh_stale_heads_with_same_content(store, task_workspace):
    folder, _workspace = task_workspace
    _register_slides_source(folder, b"%PDF-1.4 first")
    pages, _analysis = _record_slide_chain(folder)
    assert pages[0].version == 1

    same_pages = record_slide_pages(folder)
    assert same_pages[0].id == pages[0].id
    assert same_pages[0].version == 1

    frames = Path(folder) / "frames"
    frames.mkdir()
    frame_names = ["frame_00_00.jpg", "frame_00_30.jpg"]
    for name in frame_names:
        (frames / name).write_bytes(f"frame {name}".encode())
    recording = Path(folder) / "lecture.mp4"
    recording.write_bytes(b"video-1")
    _register_source_artifact(
        folder,
        "source.recording",
        "lecture.mp4",
        path="lecture.mp4",
        filename="lecture.mp4",
        size=len(recording.read_bytes()),
        sha256=_sha(recording.read_bytes()),
    )
    all_list, selected_list = record_frame_lists(folder, frame_names, frame_names[:1])
    recorded = record_frame_files(
        folder, [str(frames / name) for name in frame_names], selected_names=frame_names[:1]
    )
    assert (all_list.version, selected_list.version) == (1, 1)
    assert [artifact.version for artifact in recorded] == [1, 1]

    _register_slides_source(folder, b"%PDF-1.4 second")
    recording.write_bytes(b"video-2")
    _register_source_artifact(
        folder,
        "source.recording",
        "lecture.mp4",
        path="lecture.mp4",
        filename="lecture.mp4",
        size=len(recording.read_bytes()),
        sha256=_sha(recording.read_bytes()),
    )

    refreshed_pages = record_slide_pages(folder)
    assert refreshed_pages[0].version == 2

    refreshed_all, refreshed_selected = record_frame_lists(folder, frame_names, frame_names[:1])
    assert (refreshed_all.version, refreshed_selected.version) == (2, 2)

    refreshed_frames = record_frame_files(
        folder, [str(frames / name) for name in frame_names], selected_names=frame_names[:1]
    )
    assert [artifact.version for artifact in refreshed_frames] == [2, 1]
    assert stale_artifacts(folder, "slides.pages") == set()
    assert stale_artifacts(folder, "recording.frames") == set()
    assert stale_artifacts(folder, "recording.frame") == set()


def test_json_batch_entry_can_override_the_default_lineage(store, task_workspace):
    folder, workspace = task_workspace
    source = _register_slides_source(folder, b"original")
    default = {"inputs": [artifact_ref(source)]}
    record_json_artifacts(
        folder,
        [
            ("recording.frames", "all", {"frames": []}),
            ("recording.frames", "selected", {"frames": []}, {"inputs": []}),
        ],
        input_lineage=default,
    )
    assert store.head(workspace, "recording.frames", "all").input_lineage == default
    assert store.head(workspace, "recording.frames", "selected").input_lineage == {"inputs": []}
    _register_slides_source(folder, b"updated")
    assert stale_artifacts(folder, "recording.frames") == {("recording.frames", "all")}


def test_selected_frame_list_stales_when_the_all_frame_list_changes(store, task_workspace):
    folder, _workspace = task_workspace
    recording = Path(folder) / "lecture.mp4"
    recording.write_bytes(b"video-1")
    _register_source_artifact(
        folder,
        "source.recording",
        "lecture.mp4",
        path="lecture.mp4",
        filename="lecture.mp4",
        size=len(recording.read_bytes()),
        sha256=_sha(recording.read_bytes()),
    )

    all_list, selected_list = record_frame_lists(folder, ["frame_00_00.jpg"], ["frame_00_00.jpg"])
    assert (all_list.version, selected_list.version) == (1, 1)
    assert selected_list.input_lineage["inputs"][-1] == {
        "kind": "recording.frames",
        "key": "all",
        "sha256": all_list.content_ref["sha256"],
    }

    same_all, same_selected = record_frame_lists(folder, ["frame_00_00.jpg"], ["frame_00_00.jpg"])
    assert same_all.id == all_list.id and same_selected.id == selected_list.id
    assert (same_all.version, same_selected.version) == (1, 1)

    changed_all, no_selected = record_frame_lists(
        folder, all_frames=["frame_00_00.jpg", "frame_00_30.jpg"]
    )
    assert changed_all.version == 2 and no_selected is None
    assert ("recording.frames", "selected") in stale_artifacts(folder, "recording.frames")

    no_all, refreshed_selected = record_frame_lists(folder, selected_frames=["frame_00_00.jpg"])
    assert no_all is None and refreshed_selected.version == 2
    assert refreshed_selected.input_lineage["inputs"][-1] == {
        "kind": "recording.frames",
        "key": "all",
        "sha256": changed_all.content_ref["sha256"],
    }
    assert stale_artifacts(folder, "recording.frames") == set()


def test_old_selected_head_without_all_lineage_stays_current(store, task_workspace):
    folder, workspace = task_workspace
    recording = Path(folder) / "lecture.mp4"
    recording.write_bytes(b"video-1")
    source = _register_source_artifact(
        folder,
        "source.recording",
        "lecture.mp4",
        path="lecture.mp4",
        filename="lecture.mp4",
        size=len(recording.read_bytes()),
        sha256=_sha(recording.read_bytes()),
    )
    store.put_json(
        workspace,
        "recording.frames",
        "selected",
        {"frames": ["frame_00_00.jpg"]},
        producer="recipe:recording",
        input_lineage={"inputs": [artifact_ref(source)]},
    )
    record_frame_lists(folder, all_frames=["frame_00_00.jpg"])
    record_frame_lists(folder, all_frames=["frame_00_00.jpg", "frame_00_30.jpg"])
    assert ("recording.frames", "selected") not in stale_artifacts(folder, "recording.frames")


def test_migrated_head_traces_self_reference_to_source(store, task_workspace):
    folder, workspace = task_workspace
    source = _register_slides_source(folder, b"%PDF-1.4 first")
    legacy = store.put_json(
        workspace,
        "slides.page_analysis",
        "all_pages",
        {"page_001": "first page"},
        schema_version=0,
        normalize=False,
        producer="legacy",
        input_lineage={"inputs": [artifact_ref(source)]},
    )
    assert (legacy.version, legacy.schema_version) == (1, 0)

    migrated, payload = read_json_artifact(folder, "slides.page_analysis", "all_pages")
    assert migrated.version == 2
    assert migrated.schema_version == 1
    assert payload == {"page_001": {"detailed_markdown": "first page"}}
    assert migrated.input_lineage["inputs"] == [artifact_ref(legacy)]
    assert stale_artifacts(folder, "slides.page_analysis") == set()

    _register_slides_source(folder, b"%PDF-1.4 second")
    assert ("slides.page_analysis", "all_pages") in stale_artifacts(folder, "slides.page_analysis")

    _register_slides_source(folder, b"%PDF-1.4 first")
    assert stale_artifacts(folder, "slides.page_analysis") == set()


def test_staleness_isolated_per_workspace(store, task_workspace, tmp_path):
    folder, _workspace = task_workspace
    _register_slides_source(folder, b"%PDF-1.4 first")
    _record_slide_chain(folder)
    assert stale_artifacts(folder) == set()

    other_folder = tmp_path / "users" / "alice" / "tasks" / "task-2"
    other_folder.mkdir(parents=True)
    _register_slides_source(str(other_folder), b"%PDF-1.4 other")
    other_slides = other_folder / "slides_img"
    other_slides.mkdir()
    (other_slides / "page_001.png").write_bytes(b"other image")
    record_slide_pages(str(other_folder))
    record_slide_page_analysis(str(other_folder), {"page_001": {"detailed_markdown": "other"}})

    _register_slides_source(str(other_folder), b"%PDF-1.4 other 2")
    assert ("slides.page_analysis", "all_pages") in stale_artifacts(str(other_folder))
    assert stale_artifacts(folder) == set()


def test_transcript_follows_the_subtitle_when_a_plain_text_transcript_comes_from_it(store, task_workspace):
    folder, _workspace = task_workspace
    root = Path(folder)
    (root / "lecture.mp4").write_bytes(b"video-1")
    (root / "lecture.srt").write_text("old subtitle", encoding="utf-8")
    _register_source_artifact(
        folder,
        "source.recording",
        "lecture.mp4",
        path="lecture.mp4",
        filename="lecture.mp4",
        size=(root / "lecture.mp4").stat().st_size,
        sha256=_sha((root / "lecture.mp4").read_bytes()),
    )
    _register_source_artifact(
        folder,
        "source.subtitle",
        "lecture.srt",
        path="lecture.srt",
        filename="lecture.srt",
        size=(root / "lecture.srt").stat().st_size,
        sha256=_sha((root / "lecture.srt").read_bytes()),
    )
    (root / "transcription.txt").write_text("old subtitle", encoding="utf-8")
    transcript = _record_transcript(folder, str(root / "transcription.txt"))
    assert transcript is not None
    assert [entry["kind"] for entry in transcript.input_lineage["inputs"]] == ["source.subtitle"]
    assert stale_artifacts(folder, "recording.transcript") == set()

    (root / "lecture.mp4").write_bytes(b"video-2")
    _register_source_artifact(
        folder,
        "source.recording",
        "lecture.mp4",
        path="lecture.mp4",
        filename="lecture.mp4",
        size=(root / "lecture.mp4").stat().st_size,
        sha256=_sha((root / "lecture.mp4").read_bytes()),
    )
    assert stale_artifacts(folder, "recording.transcript") == set()

    (root / "lecture.srt").write_text("new subtitle", encoding="utf-8")
    _register_source_artifact(
        folder,
        "source.subtitle",
        "lecture.srt",
        path="lecture.srt",
        filename="lecture.srt",
        size=(root / "lecture.srt").stat().st_size,
        sha256=_sha((root / "lecture.srt").read_bytes()),
    )
    assert ("recording.transcript", "transcript") in stale_artifacts(folder)


def test_migration_keeps_downstream_current_until_the_migrated_content_changes(store, task_workspace):
    folder, workspace = task_workspace
    source = _register_slides_source(folder, b"%PDF-1.4 first")
    legacy = store.put_json(
        workspace,
        "slides.page_analysis",
        "all_pages",
        {"page_001": "first page"},
        schema_version=0,
        normalize=False,
        producer="legacy",
        input_lineage={"inputs": [artifact_ref(source)]},
    )
    store.put_text(
        workspace,
        "note.chapter",
        "ch_01",
        "## First",
        input_lineage=head_inputs(folder, ("slides.page_analysis", "*")),
    )
    assert stale_artifacts(folder, "note.chapter") == set()

    migrated, payload = read_json_artifact(folder, "slides.page_analysis", "all_pages")
    assert migrated.version == legacy.version + 1
    assert payload == {"page_001": {"detailed_markdown": "first page"}}
    assert stale_artifacts(folder, "note.chapter") == set()

    store.put_text(
        workspace,
        "note.chapter",
        "ch_02",
        "## Second",
        input_lineage=head_inputs(folder, ("slides.page_analysis", "*")),
    )
    assert stale_artifacts(folder, "note.chapter") == set()

    record_slide_page_analysis(folder, {"page_001": {"detailed_markdown": "second page"}})
    assert ("note.chapter", "ch_01") in stale_artifacts(folder, "note.chapter")
    assert ("note.chapter", "ch_02") in stale_artifacts(folder, "note.chapter")


def test_a_reference_without_a_content_hash_compares_the_version_it_names(store, task_workspace):
    folder, workspace = task_workspace
    outline = store.put_text(workspace, "note.outline", "outline", "{}")
    ref = {key: value for key, value in artifact_ref(outline).items() if key != "sha256"}
    store.put_text(workspace, "note.chapter", "ch_01", "## First", input_lineage={"inputs": [ref]})

    store.put_text(workspace, "note.outline", "outline", "{}")
    assert stale_artifacts(folder, "note.chapter") == set()

    store.put_text(workspace, "note.outline", "outline", '{"summary": "new"}')
    assert stale_artifacts(folder, "note.chapter") == {("note.chapter", "ch_01")}
