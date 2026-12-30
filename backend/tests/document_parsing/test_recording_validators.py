"""Recording validation uses the original cues, stored frame list and audio metadata."""

import io
import json
from pathlib import Path

import pytest
from PIL import Image

import app.validator_catalog  # noqa: F401
from app.kernel.artifacts import record_json_artifact, record_reference_artifact, workspace_for_task_folder
from app.kernel.validation import Candidate, ValidationContext, validate
from app.note_generation.chaptered.source_index import index_sources, page_texts
from app.note_generation.chaptered.transcript import parse_transcript

FIXTURES = Path(__file__).parents[1] / "fixtures"


@pytest.fixture
def ctx(data_tmp_path):
    folder = data_tmp_path / "recording"
    folder.mkdir()
    context = ValidationContext(workspace_for_task_folder(str(folder)))
    yield context
    context.store.delete_workspaces([context.workspace])


def _check(ctx, kind, content=None, key="all", **ref):
    report = validate(Candidate(f"recording.{kind}", key, content, ref, ctx))
    assert all(issue.location and issue.example for issue in report.issues if issue.severity == "error")
    return report


def _reject(report, *codes):
    assert not report.passed
    assert set(codes) == {issue.code for issue in report.issues if issue.severity == "error"}


def _duration(ctx, seconds):
    record_reference_artifact(ctx.folder, "recording.audio", "a.wav", "a.wav", metadata={"duration_sec": seconds})


def _image():
    stream = io.BytesIO()
    Image.new("RGB", (8, 8)).save(stream, format="PNG")
    return stream.getvalue()


def _frames(ctx, *names):
    folder = Path(ctx.folder) / "frames"
    folder.mkdir()
    for name in names:
        (folder / name).write_bytes(_image())


def test_audio_requires_registered_bytes(ctx):
    _reject(_check(ctx, "audio", path="a.wav"), "missing_file")
    path = Path(ctx.folder) / "a.wav"
    path.write_bytes(b"")
    _reject(_check(ctx, "audio", path="a.wav"), "empty_file")
    path.write_bytes(b"audio")
    _reject(_check(ctx, "audio", path="a.wav", size=6), "size_mismatch")
    assert _check(ctx, "audio", path="a.wav", size=5).passed


def test_frame_lists_compare_numeric_times_and_selected_membership(ctx):
    _duration(ctx, 6000)
    first, last, other = "frame_99_59.jpg", "frame_100_06.png", "frame_100_07.jpg"
    _frames(ctx, first, last, other)
    frames = {"frames": [first, last]}
    record_json_artifact(ctx.folder, "recording.frames", "all", frames)
    assert not _check(ctx, "frames", frames).issues
    assert not _check(ctx, "frames", {"frames": [last]}, key="selected").issues
    for names in ([last, first], [first, first]):
        _reject(_check(ctx, "frames", {"frames": names}), "unordered_frames")
    _reject(_check(ctx, "frames", {"frames": [other]}, key="selected"), "unknown_frame", "frame_after_end")
    _reject(_check(ctx, "frames", {"frames": ["frame_00_02.jpg"]}), "missing_frame")
    _reject(_check(ctx, "frames", {"frames": ["prefix_frame_00_02.jpg"]}), "invalid_frame_name")


def test_selected_without_all_checks_the_files(ctx):
    _duration(ctx, 90)
    _frames(ctx, "frame_01_00.jpg")
    report = _check(ctx, "frames", {"frames": ["frame_01_00.jpg"]}, key="selected")
    assert report.passed and [issue.code for issue in report.issues] == ["source_unavailable"]


def test_frame_checks_the_supplied_image_and_time(ctx):
    _duration(ctx, 6000)
    image = _image()
    assert not _check(ctx, "frame", image, "frame_100_06.png").issues
    _reject(_check(ctx, "frame", image, "frame_100_07.png"), "frame_after_end")
    _reject(_check(ctx, "frame", image, "frame_1_01.jpg"), "invalid_frame_name")
    _reject(_check(ctx, "frame", image[:-12], "frame_01_01.png"), "invalid_image")


def test_real_frame_descriptions_require_each_frame(ctx):
    pages = json.loads((FIXTURES / "acceptance" / "frames.json").read_text(encoding="utf-8"))
    _duration(ctx, 90)
    _frames(ctx, "frame_00_00.png", "frame_00_30.png", "frame_01_00.png")
    report = _check(ctx, "page_analysis", pages)
    assert report.passed and not report.issues
    assert report.metrics["described_pages"] == 3

    (Path(ctx.folder) / "frames" / "frame_00_30.png").unlink()
    report = _check(ValidationContext(ctx.workspace), "page_analysis", pages)
    _reject(report, "missing_frame")
    assert report.issues[0].location == "pages/frame_00_30"


def test_descriptions_accept_both_image_types_and_individual_blanks(ctx):
    _duration(ctx, 6000)
    _frames(ctx, "frame_99_59.jpg", "frame_100_06.png", "frame_100_07.jpg")
    pages = {"frame_99_59": " ", "frame_100_06": {"detailed_markdown": "## 向量空间"}}
    report = _check(ctx, "page_analysis", pages)
    assert report.passed and [issue.code for issue in report.issues] == ["empty_page"]
    index = index_sources(ctx.folder, {}, page_texts(pages), [])
    assert [item.title for item in index.items] == ["", "向量空间"]
    pages["frame_99_59"] = {"detailed_markdown": 42}
    report = _check(ctx, "page_analysis", pages)
    _reject(report, "invalid_description")
    assert report.issues[0].location == "pages/frame_99_59"
    for empty in ({}, {"frame_99_59": {"detailed_markdown": " "}}):
        _reject(_check(ctx, "page_analysis", empty), "empty_artifact")
    _reject(_check(ctx, "page_analysis", {"frame_99_00": "Intro"}), "missing_frame")
    _reject(_check(ctx, "page_analysis", {"frame_100_07": "End"}), "frame_after_end")


def test_unknown_duration_still_checks_frames_and_transcript_order(ctx):
    _frames(ctx, "frame_101_20.jpg")
    for report in (
        _check(ctx, "frame", _image(), "frame_101_20.jpg"),
        _check(ctx, "frames", {"frames": ["frame_101_20.jpg"]}),
        _check(ctx, "page_analysis", {"frame_101_20": "Summary"}),
        _transcript(ctx, (6080, 6081)),
    ):
        assert report.passed and [issue.code for issue in report.issues] == ["source_unavailable"]
    _reject(_transcript(ctx, (12, 13), (10, 11)), "unordered_timestamps")


def _transcript(ctx, *times):
    segments = [{"start": start, "end": end, "text": "重复的字幕"} for start, end in times]
    return _check(ctx, "transcript", {"format": "json", "content": json.dumps({"segments": segments})})


def test_lecture_vtt_requires_recording_long_enough_for_last_cue(ctx):
    transcript = {"format": "vtt", "content": (FIXTURES / "sample-lecture.vtt").read_text(encoding="utf-8")}
    _duration(ctx, 180)
    report = _check(ctx, "transcript", transcript)
    assert report.passed and not report.issues
    assert report.metrics["segments"] == 71

    _duration(ctx, 171)
    report = _check(ValidationContext(ctx.workspace), "transcript", transcript)
    _reject(report, "timestamp_after_end")
    assert report.issues[0].location == "segments/70"


def test_raw_repeated_cues_keep_order_and_span_errors(ctx):
    _duration(ctx, 10)
    assert not _transcript(ctx, (4, 5), (3, 4), (16, 16)).issues
    _reject(_transcript(ctx, (4, 5), (2.99, 3)), "unordered_timestamps")
    _reject(_transcript(ctx, (4, 5), (5, 4)), "negative_span")
    _reject(_transcript(ctx, (16.01, 17)), "timestamp_after_end")


def test_missing_timestamp_is_distinct_from_zero(ctx):
    _duration(ctx, 10)
    assert not _transcript(ctx, (0, 0), (3, None), (None, 5)).issues
    _reject(_transcript(ctx, (3, 0)), "negative_span")


def test_invalid_json_time_rejected_for_subtitle_and_transcript(ctx):
    content = '{"segments":[{"start":"wrong","end":4,"text":"Hi"}]}'
    (Path(ctx.folder) / "bad.json").write_text(content)
    source = Candidate("source.subtitle", "bad.json", None, {"path": "bad.json"}, ctx)
    _reject(validate(source), "unreadable_subtitle")
    _duration(ctx, 10)
    _reject(_check(ctx, "transcript", {"format": "json", "content": content}), "invalid_timestamp")


@pytest.mark.parametrize(
    ("start", "end"),
    [(True, None), (None, False), (None, "wrong"), ("NaN", 4), (None, float("inf")), (-4, 4), ([], None)],
)
def test_invalid_timestamp_identifies_original_segment(ctx, start, end):
    content = json.dumps([None, {"start": start, "end": end, "text": "Hi"}])
    report = _check(ctx, "transcript", {"format": "json", "content": content})
    _reject(report, "invalid_timestamp")
    assert report.issues[0].location == "segments/1"


def test_readable_json_timestamps_and_missing_times(ctx):
    _duration(ctx, 10)
    for segment, times in [({"start": "1.25", "end": "3"}, (1.25, 3)), ({"start": None}, (0, 0))]:
        content = json.dumps({"segments": [{**segment, "text": "Hello"}]})
        report = _check(ctx, "transcript", {"format": "json", "content": content})
        assert report.passed
        assert [issue.code for issue in report.issues] == (["untimed_transcript"] if not times[1] else [])
        [parsed] = parse_transcript(content)
        assert (parsed.start, parsed.end) == times


def test_overlap_and_late_end_are_allowed(ctx):
    _duration(ctx, 10)
    srt = "1\n00:00:01,000 --> 00:00:06,000\nFirst\n\n2\n00:00:03,000 --> 00:00:07,000\nNext"
    assert not _check(ctx, "transcript", {"format": "srt", "content": srt}).issues
    vtt = "WEBVTT\n\n00:00:01.000 --> 23:59:59.999\nFirst"
    report = _check(ctx, "transcript", {"format": "vtt", "content": vtt})
    assert report.passed and [issue.code for issue in report.issues] == ["segment_end_after_recording"]
    late = "WEBVTT\n\n00:00:20.000 --> 00:00:21.000\nFirst\n\nAnother paragraph in the same cue."
    _reject(_check(ctx, "transcript", {"format": "vtt", "content": late}), "timestamp_after_end")


def test_transcript_counts_all_errors_and_samples_each_code(ctx):
    _duration(ctx, 10)
    report = _transcript(ctx, *([(3, 2)] * 20), (20, 21))
    _reject(report, "negative_span", "timestamp_after_end")
    assert report.metrics["negative_span"] == 20
    assert report.metrics["timestamp_after_end"] == 1
    assert report.issue_count == 21
    assert len(report.issues) == 4
    report = _transcript(ctx, *([("wrong", None)] * 5), (20, 21))
    _reject(report, "invalid_timestamp", "timestamp_after_end")
    assert report.issue_count == 6 and len(report.issues) == 4


def test_untimed_text_and_empty_transcripts(ctx):
    report = _check(ctx, "transcript", {"format": "txt", "content": "讲解向量空间"})
    assert report.passed and [issue.code for issue in report.issues] == ["untimed_transcript"]
    assert parse_transcript("讲解向量空间")[0].text == "讲解向量空间"
    for fmt, content in (
        ("txt", "  \n"),
        ("vtt", "WEBVTT\n"),
        ("json", '{"segments":[{"start":1,"end":2,"text":" "}]}'),
    ):
        _reject(_check(ctx, "transcript", {"format": fmt, "content": content}), "empty_artifact")
