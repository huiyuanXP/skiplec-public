"""Recording screenshot commit-lock behavior: one model call per frame and one page-analysis checkpoint."""

from __future__ import annotations

import base64
import hashlib
from contextlib import contextmanager
from dataclasses import dataclass, field
from types import SimpleNamespace

from PIL import Image

from app.document_parsing import image_descriptions, recording_processor
from app.document_parsing.task_service import TaskStatus
from app.document_parsing.task_specs import RecordingSpec, ScreenshotSpec
from app.gateway.billing import CallAttribution
from app.kernel.artifacts import get_artifact_store, workspace_for_task_folder
from app.llm.gpt_handler import gpt_handler
from app.persistence import locking
from app.persistence.locking import NamedLockTimeout
from app.shared.stage_inputs import file_sha256, input_sha256, mark_stage_current


@dataclass
class Calls:
    """Model traffic of one task run: who it was recorded under and which images were sent."""

    attributions: list[CallAttribution] = field(default_factory=list)
    images: list[str] = field(default_factory=list)


class FakeTaskManager:
    def __init__(self, clerk_user_id: str = "clerk_test") -> None:
        self.clerk_user_id = clerk_user_id
        self.last_status: TaskStatus | None = None
        self.last_error: str | None = None
        self.last_result: dict | None = None

    def get_task(self, _task_id: str, *, strict: bool = False):
        return SimpleNamespace(clerk_user_id=self.clerk_user_id, status=TaskStatus.PROCESSING)

    def update_task_status(self, _task_id: str, status: TaskStatus, **kwargs) -> bool:
        self.last_status = status
        self.last_error = kwargs.get("error_message")
        self.last_result = kwargs.get("result")
        return True

    def should_stop(self, _task_id: str) -> bool:
        return self.last_status in (TaskStatus.CANCELLED, TaskStatus.FAILED)


def _image_bytes(messages) -> list[bytes]:
    images: list[bytes] = []
    for message in messages:
        content = message.get("content")
        if not isinstance(content, list):
            continue
        for part in content:
            if part.get("type") == "image_url":
                url = part["image_url"]["url"]
                images.append(base64.b64decode(url.split(",", 1)[1]))
    return images


def _run_recording_task(
    data_tmp_path,
    monkeypatch,
    *,
    busy_lock: bool,
    inspect: dict | None = None,
    keep: bool = False,
):
    task_folder = data_tmp_path / "task-recording"
    frames = task_folder / "frames"
    frames.mkdir(parents=True)
    Image.new("RGB", (16, 16), (10, 20, 30)).save(frames / "frame_00_00.jpg", format="JPEG")
    video_path = task_folder / "lecture.mp4"
    video_path.write_bytes(b"video")
    mark_stage_current(
        str(frames / "frames.input.json"),
        input_sha256(video=file_sha256(str(video_path)), interval_seconds=ScreenshotSpec().frame_interval_seconds),
    )
    frame_names = {
        hashlib.sha256(path.read_bytes()).hexdigest(): path.stem for path in frames.glob("frame_*.jpg")
    }

    monkeypatch.setattr(locking, "WRITER_LOCK_RETRY_DELAY_SECONDS", 0)
    calls = Calls()

    class FakeService:
        provider_id = "builtin"

        def generate_response(self, *, messages, model, **kwargs):
            for data in _image_bytes(messages):
                calls.images.append(frame_names.get(hashlib.sha256(data).hexdigest(), "?"))
            return {
                "choices": [{"message": {"role": "assistant", "content": "frame"}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 100, "completion_tokens": 20},
            }

    service = FakeService()

    def chat_service(_clerk_user_id, _provider_id, _model, _capability, *, attribution, **_kwargs):
        calls.attributions.append(attribution)
        return service

    monkeypatch.setattr("app.llm.gpt_handler.get_chat_service", chat_service)
    monkeypatch.setattr(
        gpt_handler,
        "get_endpoint_config",
        lambda *_args, **_kwargs: SimpleNamespace(
            driver="openai_chat", api_key="key", base_url="http://llm", endpoint_id="builtin"
        ),
    )

    attempts = {"count": 0}
    real_lock = image_descriptions.folder_projection_lock

    @contextmanager
    def flaky_lock(kind, folder):
        attempts["count"] += 1
        if busy_lock:
            raise NamedLockTimeout(f"artifact-projection:{kind}:test")
        with real_lock(kind, folder):
            yield

    monkeypatch.setattr(image_descriptions, "folder_projection_lock", flaky_lock)
    manager = FakeTaskManager()
    monkeypatch.setattr(recording_processor, "task_manager", manager)
    workspace = workspace_for_task_folder(str(task_folder))
    try:
        recording_processor.process_recording_task(
            task_id="task-recording",
            file_path=str(video_path),
            model="model",
            original_filename="lecture.mp4",
            spec=RecordingSpec(sources=("screenshot",)),
            provider="builtin",
        )
        if inspect is not None:
            store = get_artifact_store()
            inspect["workspace"] = workspace
            inspect["history"] = store.history(workspace, "recording.page_analysis", "all_pages")
            inspect["head"] = store.head(workspace, "recording.page_analysis", "all_pages")
            inspect["checkpoints"] = [
                record
                for record in store.list_workspace_checkpoints(workspace)
                if record.artifact_kind == "recording.page_analysis"
            ]
    finally:
        if not keep:
            get_artifact_store().delete_workspaces([workspace])
    return attempts, calls, manager


def test_recording_commit_lock_timeout_fails_after_one_model_call(data_tmp_path, monkeypatch):
    attempts, calls, manager = _run_recording_task(data_tmp_path, monkeypatch, busy_lock=True)

    assert attempts["count"] == locking.WRITER_LOCK_MAX_ATTEMPTS
    assert calls.attributions == [CallAttribution("recording_parse", task_id="task-recording")]
    assert calls.images == ["frame_00_00"]
    assert manager.last_status == TaskStatus.FAILED
    assert "Timed out waiting for named lock" in (manager.last_error or "")


def test_recording_parse_writes_one_page_analysis_checkpoint(data_tmp_path, monkeypatch):
    inspect: dict = {}
    attempts, calls, manager = _run_recording_task(
        data_tmp_path, monkeypatch, busy_lock=False, inspect=inspect, keep=True
    )
    workspace = inspect["workspace"]
    try:
        assert attempts["count"] == 1
        assert calls.attributions == [CallAttribution("recording_parse", task_id="task-recording")]
        assert calls.images == ["frame_00_00"]
        assert manager.last_status == TaskStatus.COMPLETED
        assert manager.last_result is not None
        assert manager.last_result["failed_images"] == []
        assert [artifact.version for artifact in inspect["history"]] == [1]
        assert list(get_artifact_store().read_json(inspect["head"])) == ["frame_00_00"]
        checkpoints = inspect["checkpoints"]
        assert len(checkpoints) == 1
        assert (checkpoints[0].version_before, checkpoints[0].version_after) == (None, 1)
    finally:
        get_artifact_store().delete_workspaces([workspace])


def _run_failing_recording_pipelines(monkeypatch, screenshot_error: str, transcript_error: str):
    manager = FakeTaskManager()
    monkeypatch.setattr(recording_processor, "task_manager", manager)

    def fail_in_parallel(*_args, until=None, **_kwargs):
        if until == "extract":
            return ([], False)
        raise RuntimeError(screenshot_error)

    def fail_transcript(*_args, until=None, **_kwargs):
        if until == "extract_audio":
            return None
        raise RuntimeError(transcript_error)

    monkeypatch.setattr(recording_processor, "run_screenshots", fail_in_parallel)
    monkeypatch.setattr(recording_processor, "run_transcript", fail_transcript)
    recording_processor.process_recording_task(
        task_id="task-recording-fail",
        file_path="/tmp/missing-recording.mp4",
        model="model",
        original_filename="lecture.mp4",
        spec=RecordingSpec(sources=("screenshot", "transcript")),
        provider="builtin",
    )
    assert manager.last_status == TaskStatus.FAILED
    return manager.last_error


def test_recording_pipelines_report_one_failure_when_both_messages_match(monkeypatch):
    message = "Transcription is not set up. Choose a connection and model in Settings → Models → Transcription."

    error = _run_failing_recording_pipelines(monkeypatch, message, message)

    assert error == message
    assert "screenshots failed" not in error and "transcript failed" not in error


def test_recording_pipelines_keep_each_distinct_failure_label(monkeypatch):
    error = _run_failing_recording_pipelines(monkeypatch, "screenshots broke", "transcript broke")

    assert error == "screenshots failed: screenshots broke; transcript failed: transcript broke"
