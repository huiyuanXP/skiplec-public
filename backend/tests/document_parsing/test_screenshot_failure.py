import json
import subprocess

import pytest

from app.document_parsing import recording_processor
from app.document_parsing.image_descriptions import ImageDescriptions
from app.document_parsing.screenshot_failure import classify_screenshot_failure
from app.document_parsing.task_service import TaskStatus, TaskType, task_manager
from app.document_parsing.task_specs import RecordingSpec
from app.document_parsing.transcript_pipeline import TranscriptResult


def test_incomplete_recording_keeps_only_durations():
    error = RuntimeError("Incomplete recording: 17.125s readable, expected 90s. [h264] damaged packet")
    assert classify_screenshot_failure(error).model_dump() == {
        "reason": "incomplete",
        "readable_seconds": 17.125,
        "expected_seconds": 90,
    }


@pytest.mark.parametrize(
    ("cause", "reason"),
    [
        (subprocess.CalledProcessError(1, "ffmpeg", stderr="moov atom not found"), "unreadable"),
        (subprocess.CalledProcessError(228, "ffmpeg", stderr="No space left on device"), "failed"),
        (subprocess.CalledProcessError(1, "ffmpeg", stderr=b"disk quota EXCEEDED"), "failed"),
        (subprocess.CalledProcessError(1, "ffmpeg", stderr="Cannot allocate memory"), "failed"),
        (subprocess.CalledProcessError(255, "ffmpeg", stderr="Exiting normally, received signal 15"), "failed"),
        (subprocess.CalledProcessError(-9, "ffmpeg"), "failed"),
        (FileNotFoundError("ffmpeg"), "failed"),
        (None, "failed"),
    ],
)
def test_failure_uses_process_cause(cause, reason):
    with pytest.raises(RuntimeError) as error:
        raise RuntimeError("extraction failed") from cause

    assert classify_screenshot_failure(error.value).model_dump() == {
        "reason": reason,
        "readable_seconds": None,
        "expected_seconds": None,
    }


def _decode_failure(*_args, **_kwargs):
    stderr = "[h264 @ 0x1234] Invalid NAL unit size"
    raise RuntimeError(f"ffmpeg failed: {stderr}") from subprocess.CalledProcessError(1, "ffmpeg", stderr=stderr)


def test_transcript_survives_decode_failure_and_retry_clears_failure(monkeypatch, created_test_user, tmp_path):
    owner = f"clerk_{created_test_user}"
    task = task_manager.create_task(
        TaskType.RECORDING,
        "model",
        "lecture.mp4",
        owner,
        short_id="lecture",
        result={"warnings": ["screenshots skipped: [h264] previous failure"]},
    )
    monkeypatch.setattr(recording_processor, "run_screenshots", _decode_failure)
    monkeypatch.setattr(recording_processor, "run_transcript", lambda *_a, **_k: TranscriptResult("lecture.vtt"))

    def run():
        recording_processor.process_recording_task(
            task.id, str(tmp_path / "lecture.mp4"), task.model, task.original_filename, spec=RecordingSpec()
        )
        completed = task_manager.get_task(task.id)
        assert completed.status == TaskStatus.COMPLETED
        assert completed.result["transcription_path"] == "lecture.vtt"
        return completed.result

    try:
        result = run()
        assert result["screenshot_failure"] == {
            "reason": "unreadable",
            "readable_seconds": None,
            "expected_seconds": None,
        }
        assert "h264" not in json.dumps(result)

        assert task_manager.reopen_task(task.id)
        monkeypatch.setattr(
            recording_processor,
            "run_screenshots",
            lambda *_a, **_k: ImageDescriptions(
                str(tmp_path / "frames"), None, 0, [], ["similarity filter warning"], False
            ),
        )
        recovered = run()
        assert recovered["screenshot_failure"] is None
        assert recovered["warnings"] == ["similarity filter warning"]
    finally:
        task_manager.delete_tasks_by_folder("lecture", owner)


def test_extraction_failure_with_screenshots_only_fails_the_task(monkeypatch, created_test_user, tmp_path):
    owner = f"clerk_{created_test_user}"
    task = task_manager.create_task(
        TaskType.RECORDING,
        "model",
        "lecture.mp4",
        owner,
        short_id="lecture-only",
    )
    monkeypatch.setattr(recording_processor, "run_screenshots", _decode_failure)
    monkeypatch.setattr(recording_processor, "run_transcript", lambda *_a, **_k: pytest.fail("transcript must not run"))

    try:
        recording_processor.process_recording_task(
            task.id,
            str(tmp_path / "lecture.mp4"),
            task.model,
            task.original_filename,
            spec=RecordingSpec(sources=("screenshot",)),
        )

        failed = task_manager.get_task(task.id)
        assert failed.status == TaskStatus.FAILED
        assert "ffmpeg failed" in (failed.error_message or "")
        assert (failed.result or {}).get("screenshot_failure") is None
    finally:
        task_manager.delete_tasks_by_folder("lecture-only", owner)
