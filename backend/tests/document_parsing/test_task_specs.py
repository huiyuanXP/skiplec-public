"""Slides and recording specs: defaults, persistence round trip, and rows stored without a spec."""

import pytest

from app.document_parsing.screenshot_pipeline import ScreenshotSpec
from app.document_parsing.task_specs import RecordingSpec, SlidesSpec
from app.transcription.settings_service import TranscriptionSelection


def test_defaults_are_defined_once_and_match_the_product_flow():
    spec = RecordingSpec()

    assert spec.sources == ("transcript", "screenshot")
    assert spec.screenshot == ScreenshotSpec(frame_interval_seconds=30, similarity_threshold=5)
    assert SlidesSpec().similarity_threshold == 5


def test_recording_spec_survives_persistence():
    spec = RecordingSpec(
        sources=("screenshot",),
        screenshot=ScreenshotSpec(frame_interval_seconds=10, similarity_threshold=3),
    )

    stored = {"workflow": {"recording": spec.to_dict()}}

    assert RecordingSpec.from_task_result(stored) == spec


def test_recording_spec_persists_the_dispatch_transcription_snapshot():
    selection = TranscriptionSelection(
        endpoint_id="whisper", model="whisper-large-v3", language="en", chunk_seconds=30, parallel=2
    )
    spec = RecordingSpec(sources=("transcript",), transcription=selection)

    assert RecordingSpec.from_task_result({"workflow": {"recording": spec.to_dict()}}) == spec
    assert RecordingSpec().to_dict()["transcription"] is None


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
    assert RecordingSpec.from_task_result(legacy_workflow_row).screenshot == ScreenshotSpec()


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
