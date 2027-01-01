"""Slides and recording specs: defaults, persistence round trip, and rows stored without a spec."""

import pytest

from app.document_parsing.task_specs import (
    DEFAULT_FRAME_INTERVAL_SECONDS,
    RecordingSpec,
    ScreenshotSpec,
    SlidesSpec,
    TranscriptSpec,
)
from app.transcription.settings_service import TranscriptionSelection


def test_defaults_are_defined_once_and_match_the_product_flow():
    recording = RecordingSpec()

    assert recording.sources == ("transcript", "screenshot")
    assert (recording.frame_interval_seconds, recording.similarity_threshold) == (30, 5)
    assert DEFAULT_FRAME_INTERVAL_SECONDS == ScreenshotSpec().frame_interval_seconds == 30
    assert SlidesSpec().similarity_threshold == 5
    assert TranscriptSpec().transcription is None


def test_recording_spec_survives_persistence():
    spec = RecordingSpec(sources=("screenshot",), frame_interval_seconds=10, similarity_threshold=3)

    stored = {"workflow": {"recording": spec.to_dict()}}

    assert RecordingSpec.from_task_result(stored) == spec


def test_recording_spec_persists_the_dispatch_transcription_snapshot():
    selection = TranscriptionSelection(
        endpoint_id="whisper", model="whisper-large-v3", language="en", chunk_seconds=30, parallel=2
    )
    spec = RecordingSpec(sources=("transcript",), transcription=selection)

    assert RecordingSpec.from_task_result({"workflow": {"recording": spec.to_dict()}}) == spec
    assert RecordingSpec().to_dict()["transcription"] is None


def test_to_dict_keeps_its_stored_keys_and_order():
    selection = TranscriptionSelection(
        endpoint_id="whisper", model="whisper-large-v3", language="en", chunk_seconds=30, parallel=2
    )
    recording = RecordingSpec(transcription=selection)

    assert recording.to_dict() == {
        "sources": ["transcript", "screenshot"],
        "frame_interval_seconds": 30,
        "similarity_threshold": 5,
        "transcription": {
            "endpoint_id": "whisper",
            "model": "whisper-large-v3",
            "language": "en",
            "chunk_seconds": 30,
            "parallel": 2,
        },
    }
    assert list(recording.to_dict()) == ["sources", "frame_interval_seconds", "similarity_threshold", "transcription"]
    assert list(SlidesSpec().to_dict()) == ["similarity_threshold"]


def test_slides_spec_survives_persistence():
    stored = {"workflow": {"slides": SlidesSpec(similarity_threshold=9).to_dict()}}

    assert SlidesSpec.from_task_result(stored) == SlidesSpec(similarity_threshold=9)


@pytest.mark.parametrize("result", [None, {}, {"workflow": None}, {"workflow": {"task_folder": "f"}}])
def test_rows_without_a_spec_use_the_defaults(result):
    assert RecordingSpec.from_task_result(result) == RecordingSpec()
    assert SlidesSpec.from_task_result(result) == SlidesSpec()


def test_a_row_stored_before_the_recording_block_keeps_its_selected_sources():
    legacy_workflow_row = {"workflow": {"selected_sources": ["transcript"], "frame_interval": 2}}
    legacy_inputs_row = {"workflow": {}, "inputs": {"selected_sources": "screenshot, transcript"}}

    assert RecordingSpec.from_task_result(legacy_workflow_row).sources == ("transcript",)
    assert RecordingSpec.from_task_result(legacy_inputs_row).sources == ("screenshot", "transcript")
    legacy = RecordingSpec.from_task_result(legacy_workflow_row)
    assert (legacy.frame_interval_seconds, legacy.similarity_threshold) == (30, 5)


@pytest.mark.parametrize(
    ("result", "expected"),
    [
        ({"workflow": {"slides": {"similarity_threshold": "9"}}}, SlidesSpec(similarity_threshold=9)),
        (
            {
                "workflow": {
                    "recording": {
                        "sources": ["screenshot"],
                        "frame_interval_seconds": "12",
                        "similarity_threshold": "4",
                    }
                }
            },
            RecordingSpec(sources=("screenshot",), frame_interval_seconds=12, similarity_threshold=4),
        ),
    ],
)
def test_numeric_strings_in_old_rows_are_read_as_integers(result, expected):
    cls = SlidesSpec if isinstance(expected, SlidesSpec) else RecordingSpec

    assert cls.from_task_result(result) == expected


def test_unknown_stored_keys_are_ignored():
    stored = {
        "workflow": {
            "slides": {"similarity_threshold": 7, "frame_interval_seconds": 10, "sources": ["screenshot"]},
            "recording": {
                "sources": ["transcript"],
                "frame_interval_seconds": 12,
                "similarity_threshold": 4,
                "legacy_flag": True,
            },
        }
    }

    assert SlidesSpec.from_task_result(stored) == SlidesSpec(similarity_threshold=7)
    assert RecordingSpec.from_task_result(stored) == RecordingSpec(
        sources=("transcript",), frame_interval_seconds=12, similarity_threshold=4
    )


@pytest.mark.parametrize(
    ("stored", "expected"),
    [
        (None, None),
        ({"endpoint_id": "whisper"}, None),
        (
            {"endpoint_id": " whisper ", "model": " whisper-large-v3 "},
            TranscriptionSelection(endpoint_id="whisper", model="whisper-large-v3"),
        ),
        ({"endpoint_id": "whisper", "model": "whisper-large-v3", "chunk_seconds": "30"}, None),
        ({"endpoint_id": "whisper", "model": "whisper-large-v3", "language": 5}, None),
    ],
)
def test_partial_stored_transcription_reads_as_none_or_the_complete_selection(stored, expected):
    result = {"workflow": {"recording": {"sources": ["transcript"], "transcription": stored}}}

    assert RecordingSpec.from_task_result(result).transcription == expected


def test_flags_follow_the_sources():
    spec = RecordingSpec(sources=("transcript",))

    assert spec.transcript_enabled and not spec.screenshot_enabled


@pytest.mark.parametrize("sources", [(), ("video",)])
def test_invalid_sources_are_rejected(sources):
    with pytest.raises(ValueError):
        RecordingSpec(sources=sources)


@pytest.mark.parametrize("kwargs", [{"frame_interval_seconds": 0}, {"similarity_threshold": -1}])
def test_invalid_screenshot_settings_are_rejected(kwargs):
    with pytest.raises(ValueError):
        ScreenshotSpec(**kwargs)


@pytest.mark.parametrize(
    "make",
    [
        lambda: SlidesSpec(similarity_threshold=-1),
        lambda: RecordingSpec(frame_interval_seconds=0),
        lambda: RecordingSpec(similarity_threshold=-1),
    ],
    ids=["slides_negative_threshold", "recording_zero_interval", "recording_negative_threshold"],
)
def test_invalid_recording_settings_are_rejected(make):
    with pytest.raises(ValueError):
        make()
