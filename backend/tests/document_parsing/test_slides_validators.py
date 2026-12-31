"""Validate slide and source candidates against material files and registered workspace heads."""

import io
import json
import shutil
import subprocess
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

import pytest
from PIL import Image

import app.validator_catalog  # noqa: F401
from app.document_parsing import source_facts
from app.document_parsing.source_facts import deck_pages, frame_files, recording_duration, total_deck_pages
from app.kernel.artifact_legacy import register_source_artifacts
from app.kernel.artifacts import input_lineage_of, record_reference_artifact, workspace_for_task_folder
from app.kernel.validation import Candidate, ValidationContext, ValidationUnavailable, validate
from app.note_generation.chaptered.source_index import index_sources, page_texts
from app.notes import source_materials_state as materials
from app.shared.path_helper import StorageReadError, UniversalFileHandler
from app.shared.user_paths import resolve_user_task_folder
from tests.conftest import UNIFIED_TEST_USER
from tests.pdf_factory import Page, make_pdf


@pytest.fixture
def ctx():
    folder = Path(resolve_user_task_folder(UNIFIED_TEST_USER, uuid4().hex))
    folder.mkdir()
    context = ValidationContext(workspace_for_task_folder(str(folder)))
    yield context
    context.store.delete_workspaces([context.workspace])
    shutil.rmtree(folder)


def _pdf(ctx, name="lecture.pdf", count=2):
    (Path(ctx.folder) / name).write_bytes(make_pdf([Page(size=(130, 80))] * count))
    record_reference_artifact(ctx.folder, "source.slides", name, name)
    return materials.pdf_hash_for_name(name)


def _manifest(ctx, entries):
    UniversalFileHandler.write_checkpoint(str(Path(ctx.folder) / "pdf_manifest.json"), json.dumps(entries))


def _check(ctx, kind, content=None, *, key="all_pages", **ref):
    report = validate(Candidate(kind, key, content, ref, ctx))
    assert all(issue.location and issue.example for issue in report.issues if issue.severity == "error")
    return report


def _reject(report, code):
    assert not report.passed
    assert code in {issue.code for issue in report.issues if issue.severity == "error"}


def _png():
    stream = io.BytesIO()
    Image.new("RGB", (10, 10)).save(stream, format="PNG")
    return stream.getvalue()


def test_text_requires_all_pages_and_accepts_scans_and_global_keys(ctx):
    deck = _pdf(ctx)
    pages = {f"{deck}_001": "", f"{deck}_002": ""}
    assert _check(ctx, "slides.page_text", pages).passed
    assert _check(ctx, "slides.page_text", {"page_001": "", "page_002": ""}).passed
    _reject(_check(ctx, "slides.page_text", {f"{deck}_002": ""}), "missing_page")
    _reject(_check(ctx, "slides.page_text", {"page_001": None, "page_002": ""}), "missing_page")


def test_real_slide_descriptions_match_pdf_page_range(ctx):
    path = Path(__file__).parents[1] / "note_generation" / "fixtures" / "acceptance" / "slides.json"
    pages = json.loads(path.read_text(encoding="utf-8"))
    _pdf(ctx, count=14)
    _manifest(ctx, {"c2493c81": {"hash_name": "lecture.pdf"}})
    report = _check(ctx, "slides.page_analysis", pages)
    assert report.passed and not report.issues
    assert report.metrics == {"pages": 14, "described_pages": 14}

    pages["c2493c81_015"] = pages.pop("c2493c81_014")
    _reject(_check(ctx, "slides.page_analysis", pages), "page_out_of_range")


def test_analysis_reports_filtered_and_empty_pages_separately(ctx):
    deck = _pdf(ctx, count=3)
    pages = {f"{deck}_001": {"detailed_markdown": "## Vectors"}, f"{deck}_003": " "}
    report = _check(ctx, "slides.page_analysis", pages)
    assert report.passed and report.metrics == {"pages": 3, "described_pages": 1}
    assert [issue.code for issue in report.issues] == ["empty_page"]
    index = index_sources(ctx.folder, page_texts(pages), {}, [])
    assert [item.title for item in index.items] == ["Vectors", ""]
    for empty in ({}, {"page_001": ""}, {"page_001": {"detailed_markdown": "  "}}):
        _reject(_check(ctx, "slides.page_analysis", empty), "empty_artifact")


@pytest.mark.parametrize("invalid", [42, False, None, ["Title"]])
def test_invalid_description_reports_the_slide(ctx, invalid):
    _pdf(ctx)
    pages = {"page_001": "Intro", "page_002": {"detailed_markdown": invalid}}
    report = _check(ctx, "slides.page_analysis", pages)
    _reject(report, "invalid_description")
    assert report.issues[0].location == "pages/page_002"


@pytest.mark.parametrize("kind", ["slides.page_analysis", "slides.page_text"])
def test_page_bounds_and_replaced_pdf_alias(ctx, kind):
    deck = _pdf(ctx, count=1)
    _manifest(ctx, {deck: {"pages": 0, "hash_name": "lecture.pdf", "aliases": ["abbacafe"]}})
    assert _check(ctx, kind, {"abbacafe_001": "Intro"}).passed
    _reject(_check(ctx, kind, {"deadbeef_001": "Intro"}), "unknown_deck")
    for key in ("abbacafe_002", "page_000", f"{deck}_000", "page_002"):
        report = _check(ctx, kind, {key: "Intro"})
        _reject(report, "page_out_of_range")
        assert report.issues[0].location == f"pages/{key}"


@pytest.mark.parametrize("status", ["unregistered", "missing", "broken"])
def test_unavailable_pdf_warns_once(ctx, status):
    if status != "unregistered":
        _manifest(ctx, {"1234abcd": {"pages": 0, "hash_name": "lost.pdf"}})
    if status == "broken":
        (Path(ctx.folder) / "lost.pdf").write_bytes(b"broken")
    report = _check(ctx, "slides.page_text", {"1234abcd_001": "A", "1234abcd_002": "B"})
    assert report.passed and [issue.code for issue in report.issues] == ["source_unavailable"]
    assert total_deck_pages(ctx) is None


def test_incomplete_manifest_checks_known_bounds_only(ctx):
    _manifest(ctx, {"1234abcd": {"pages": 2}, "beefbeef": {"pages": 0, "hash_name": "lost.pdf"}})
    assert deck_pages(ctx) == {"1234abcd": 2}
    assert total_deck_pages(ctx) is None
    assert _check(ctx, "slides.page_analysis", {"beefbeef_100": "Title"}).passed
    _reject(_check(ctx, "slides.page_analysis", {"1234abcd_003": "Title"}), "page_out_of_range")
    assert _check(ctx, "slides.pages", _png(), key="page_004").passed


def test_rendered_pages_use_global_numbers_across_decks(ctx):
    first = _pdf(ctx, "first.pdf", 2)
    second = _pdf(ctx, "second.pdf", 1)
    assert deck_pages(ctx) == {first: 2, second: 1}
    assert _check(ctx, "slides.pages", _png(), key="page_003").passed
    _reject(_check(ctx, "slides.pages", _png(), key="page_004"), "page_out_of_range")
    _reject(_check(ctx, "slides.pages", b"broken", key="page_001"), "invalid_image")
    _reject(_check(ctx, "slides.pages", _png()[:-12], key="page_001"), "invalid_image")


def test_registered_pdf_page_count_is_reused_across_validation_batches(ctx):
    name = "lecture.pdf"
    (Path(ctx.folder) / name).write_bytes(make_pdf())
    head, = register_source_artifacts(ctx.folder, [{"kind": "source.slides", "key": name}])
    assert head.content_ref["metadata"] == {"filename": name, "pages": 1}
    with patch.object(source_facts, "open_pdf", side_effect=AssertionError):
        assert deck_pages(ctx) == {materials.pdf_hash_for_name(name): 1}
        assert total_deck_pages(ValidationContext(ctx.workspace)) == 1


@pytest.mark.parametrize("kind", ["slides.page_text", "slides.page_analysis"])
def test_current_pdf_supplies_bounds_through_manifest_and_material_aliases(ctx, kind):
    deck = _pdf(ctx, "current.pdf")
    _manifest(ctx, {"bbbb0000": {"original_name": "old.pdf", "pages": 1, "aliases": ["aaaa0000"]}})
    assert materials.write_state(
        ctx.folder, [materials.MaterialEntry("slides", "current.pdf", "current.pdf", ("current.pdf",))],
        pdf_hash_aliases={"bbbb0000": "cccc0000", "cccc0000": deck},
    )
    with patch.object(source_facts, "open_pdf", wraps=source_facts.open_pdf) as opened:
        for prefix in ("aaaa0000", "bbbb0000", "cccc0000", deck, "page"):
            pages = {f"{prefix}_001": "Intro", f"{prefix}_002": "Vectors"}
            assert _check(ctx, kind, pages).passed
            _reject(_check(ctx, kind, {f"{prefix}_003": "Extra"}), "page_out_of_range")
        assert total_deck_pages(ctx) == 2
        assert _check(ctx, "source.slides", path="current.pdf").passed
    opened.assert_called_once()


def test_pdf_manifest_file_mapping_and_name_hash_share_one_page_range(ctx):
    deck = _pdf(ctx, "lecture.pdf")
    _manifest(ctx, {"bbbb0000": {"original_name": "lecture.pdf", "hash_name": "bbbb0000.pdf", "pages": 3}})
    assert materials.write_state(
        ctx.folder, [materials.MaterialEntry("slides", "lecture.pdf", "lecture.pdf", ("lecture.pdf",))],
        pdf_hash_aliases={"bbbb0000": deck},
    )
    for prefix in ("bbbb0000", deck):
        assert _check(ctx, "slides.page_analysis", {f"{prefix}_002": "Title"}).passed
        _reject(_check(ctx, "slides.page_analysis", {f"{prefix}_003": "Extra"}), "page_out_of_range")
    assert total_deck_pages(ctx) == 2


def test_pre_manifest_registration_uses_original_name_and_opens_pdf_once(ctx):
    _pdf(ctx, "stored.pdf")
    assert materials.write_state(
        ctx.folder, [materials.MaterialEntry("slides", "stored.pdf", "Original.pdf", ("stored.pdf",))]
    )
    deck = materials.pdf_hash_for_name("Original.pdf")
    with patch.object(source_facts, "open_pdf", wraps=source_facts.open_pdf) as opened:
        for key in ("page_001", "page_002"):
            assert _check(ctx, "slides.pages", _png(), key=key).passed
        assert _check(ctx, "slides.page_analysis", {f"{deck}_002": "Title"}).passed
        assert _check(ctx, "source.slides", path="stored.pdf").passed
    opened.assert_called_once()


@pytest.mark.parametrize("kind", ["source.slides", "source.paper"])
def test_pdf_reference_requires_readable_pages(ctx, kind):
    _pdf(ctx)
    assert _check(ctx, kind, path="lecture.pdf").passed
    (Path(ctx.folder) / "broken.PDF").write_bytes(b"broken")
    _reject(_check(ctx, kind, path="broken.PDF"), "unreadable_pdf")


@pytest.mark.parametrize(
    ("kind", "name", "valid", "invalid", "code"),
    [
        ("source.recording", "lecture.mp4", b"media", b"", "empty_file"),
        (
            "source.subtitle",
            "lecture.srt",
            b"1\n00:00:00,000 --> 00:00:01,000\nHi",
            "今日は数学を勉強します".encode("shift_jis"),
            "unreadable_subtitle",
        ),
        ("source.subtitle", "lecture.txt", "你好".encode(), b" \n", "unreadable_subtitle"),
        ("source.paper_json", "paper.json", b'{"pages":[]}', b"[]", "invalid_json"),
        ("source.paper_json", "paper.json", b"{}", b"{", "invalid_json"),
    ],
)
def test_source_content_and_registered_size(ctx, kind, name, valid, invalid, code):
    _reject(_check(ctx, kind, path=name), "missing_file")
    path = Path(ctx.folder) / name
    path.write_bytes(valid)
    assert _check(ctx, kind, path=name, size=len(valid)).passed
    _reject(_check(ctx, kind, path=name, size=1000), "size_mismatch")
    path.write_bytes(invalid)
    _reject(_check(ctx, kind, path=name), code)


def test_source_read_failure_can_be_retried(ctx):
    with patch.object(UniversalFileHandler, "read_bytes", side_effect=StorageReadError("offline")):
        with pytest.raises(ValidationUnavailable):
            _check(ctx, "source.paper", path="paper.pdf")


def test_recording_metadata_precedes_file_probes(ctx):
    record_reference_artifact(ctx.folder, "recording.audio", "a.wav", "a.wav", metadata={"duration_sec": 12.5})
    with patch("subprocess.run") as probe:
        assert recording_duration(ctx) == 12.5
        probe.assert_not_called()


def test_recording_probes_only_its_own_file_and_caches_result(ctx):
    for kind, name in (("recording.audio", "a.wav"), ("source.recording", "b.mp4")):
        (Path(ctx.folder) / name).write_bytes(b"media")
        record_reference_artifact(ctx.folder, kind, name, name, metadata={"duration_sec": True})
    with patch("subprocess.run", return_value=subprocess.CompletedProcess([], 0, "25.75")) as probe:
        assert recording_duration(ctx) == recording_duration(ctx) == 25.75
        assert [Path(call.args[0][-1]).name for call in probe.call_args_list] == ["b.mp4"]


def test_several_recordings_use_the_longest_and_need_every_duration(ctx):
    for name, seconds in (("old", 5), ("new", 60)):
        source = record_reference_artifact(ctx.folder, "source.recording", f"{name}.mp4", f"{name}.mp4")
        assert recording_duration(ValidationContext(ctx.workspace)) is None
        record_reference_artifact(
            ctx.folder, "recording.audio", f"{name}.wav", f"{name}.wav",
            input_lineage=input_lineage_of(source), metadata={"duration_sec": seconds},
        )
        assert recording_duration(ValidationContext(ctx.workspace)) == seconds


def test_recording_durations_prefer_source_then_its_own_audio(ctx):
    first = record_reference_artifact(
        ctx.folder, "source.recording", "a.mp4", "a.mp4", metadata={"duration_sec": 50}
    )
    second = record_reference_artifact(ctx.folder, "source.recording", "b.mp4", "b.mp4", sha256="original")
    for name in ("a.mp3", "extra.wav"):
        record_reference_artifact(
            ctx.folder, "recording.audio", name, name, input_lineage=input_lineage_of(first),
            metadata={"duration_sec": 90},
        )
    assert recording_duration(ValidationContext(ctx.workspace)) is None
    record_reference_artifact(
        ctx.folder, "recording.audio", "b.mp3", "b.mp3", input_lineage=input_lineage_of(second),
        metadata={"duration_sec": 30},
    )
    assert recording_duration(ValidationContext(ctx.workspace)) == 50
    record_reference_artifact(ctx.folder, "source.recording", "b.mp4", "b.mp4", sha256="replacement")
    assert recording_duration(ValidationContext(ctx.workspace)) is None


def test_legacy_audio_with_two_matching_recordings_leaves_duration_unknown(ctx):
    sources = [
        record_reference_artifact(ctx.folder, "source.recording", name, name)
        for name in ("lecture.mp4", "lecture.mov")
    ]
    record_reference_artifact(
        ctx.folder, "recording.audio", "lecture.mp3", "lecture.mp3",
        input_lineage=input_lineage_of(*sources), metadata={"duration_sec": 90},
    )
    assert recording_duration(ctx) is None


def test_missing_probe_and_frame_listing(ctx):
    assert recording_duration(ctx) is None
    (Path(ctx.folder) / "a.wav").write_bytes(b"audio")
    record_reference_artifact(ctx.folder, "recording.audio", "a.wav", "a.wav")
    with patch("subprocess.run", side_effect=FileNotFoundError):
        assert recording_duration(ValidationContext(ctx.workspace)) is None
    frames = Path(ctx.folder) / "frames"
    frames.mkdir()
    (frames / "frame_00_01.jpg").write_bytes(b"image")
    (frames / "frame_00_01.json").write_text("{}")
    assert frame_files(ctx) == frozenset({"frame_00_01.jpg"})


def test_damaged_manifest_makes_validation_unavailable(ctx):
    _manifest(ctx, {"1234abcd": None})
    with pytest.raises(ValidationUnavailable, match="damaged"):
        _check(ctx, "slides.pages", _png(), key="page_001")
