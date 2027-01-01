"""Recording retries reuse the stage that already succeeded and redo only the failed one."""

from __future__ import annotations

import base64
import hashlib
import random
import shutil
import subprocess
import uuid
from pathlib import Path
from types import SimpleNamespace

import pytest
from PIL import Image
from sqlmodel import Session, delete, select

from app.core.config import settings
from app.core.db import engine
from app.core.db_models import AuthUser, TaskJob, TokenTransaction, UsageEvent
from app.document_parsing import recording_processor
from app.document_parsing.task_service import TaskStatus, TaskType, task_manager
from app.document_parsing.task_specs import RecordingSpec
from app.gateway import endpoints, protocols
from app.kernel.artifacts import get_artifact_store, workspace_for_task_folder
from app.llm.gpt_handler import gpt_handler
from app.shared.path_helper import StorageWriteError
from app.shared.user_paths import get_user_app_dir

MODEL = "gpt-6-luna"


def _noise_jpeg(path: str, seed: int) -> None:
    rng = random.Random(seed)
    image = Image.new("L", (64, 64))
    image.putdata([rng.randrange(256) for _ in range(64 * 64)])
    image.convert("RGB").save(path, format="JPEG", quality=95)


class SttUpstream:
    """The STT upstream: fails while ``failing`` is set and counts every upstream call."""

    def __init__(self) -> None:
        self.calls: list[str] = []
        self.failing = False

    def __call__(self, _endpoint, audio_path, *, call_id, **_kwargs):
        self.calls.append(audio_path)
        if self.failing:
            raise RuntimeError("stt upstream failed")
        return {"text": "hello world", "duration": 2.0, "usage": {}}


class Account:
    def __init__(self, username: str) -> None:
        self.username = username
        self.clerk_id = f"clerk_{username}"

    def usage_events(self) -> list[UsageEvent]:
        with Session(engine) as session:
            return list(
                session.exec(select(UsageEvent).where(UsageEvent.clerk_user_id == self.clerk_id)).all()
            )

    def clear(self) -> None:
        with Session(engine) as session:
            session.exec(delete(UsageEvent).where(UsageEvent.clerk_user_id == self.clerk_id))
            session.exec(delete(TokenTransaction).where(TokenTransaction.clerk_user_id == self.clerk_id))
            session.commit()


@pytest.fixture
def account(created_test_user):
    account = Account(created_test_user)
    account.clear()
    with Session(engine) as session:
        user = session.exec(select(AuthUser).where(AuthUser.clerk_user_id == account.clerk_id)).one()
        user.token_balance = 1000.0
        session.add(user)
        session.commit()
    yield account
    account.clear()


@pytest.fixture
def upstream(monkeypatch, configured_platform_provider):
    stub = SttUpstream()
    monkeypatch.setattr(settings, "APP_MODE", "clerk")
    monkeypatch.setattr(settings, "MISTRAL_API_KEY", "mistral-key")
    monkeypatch.setattr(settings, "MISTRAL_BASE_URL", "https://audio.example.com/v1")
    monkeypatch.setattr(settings, "PICTURE_AGENT_MAX_CONCURRENCY", 1)
    monkeypatch.setattr(
        endpoints, "validate_provider_base_url", lambda base_url: base_url
    )
    monkeypatch.setattr(protocols, "audio_transcribe", stub)
    return stub


@pytest.fixture
def recording(account, upstream, monkeypatch):
    """A recording task folder with a video and a fake ffmpeg/vision boundary."""

    class Recording:
        def __init__(self, task_id: str, base: Path, video: Path, screenshots_fail: dict) -> None:
            self.task_id = task_id
            self.base = base
            self.video = video
            self.screenshots_fail = screenshots_fail
            self.described: list[str] = []

    owner = account.username
    base = Path(get_user_app_dir(owner, "tasks")) / f"recording-{uuid.uuid4().hex[:8]}"
    base.mkdir(parents=True)
    video = base / "lecture.mp4"
    video.write_bytes(b"video")
    task = task_manager.create_task(
        task_type=TaskType.RECORDING,
        model=MODEL,
        original_filename="lecture.mp4",
        clerk_user_id=account.clerk_id,
        short_id=base.name,
    )
    screenshots_fail = {"on": False}
    described: list[str] = []

    def image_name(data: bytes) -> str:
        digest = hashlib.sha256(data).hexdigest()
        for path in base.rglob("*"):
            if path.is_file() and path.suffix.lower() in {".jpg", ".jpeg", ".png"}:
                if hashlib.sha256(path.read_bytes()).hexdigest() == digest:
                    return path.stem
        return "?"

    class FakeService:
        provider_id = "builtin"

        def generate_response(self, *, messages, model, **kwargs):
            if screenshots_fail["on"]:
                raise StorageWriteError("screenshots failed")
            for message in messages:
                content = message.get("content")
                if not isinstance(content, list):
                    continue
                for part in content:
                    if part.get("type") == "image_url":
                        url = part["image_url"]["url"]
                        described.append(image_name(base64.b64decode(url.split(",", 1)[1])))
            return {
                "choices": [{"message": {"role": "assistant", "content": "frame"}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 100, "completion_tokens": 20},
            }

    service = FakeService()
    monkeypatch.setattr("app.llm.gpt_handler.get_chat_service", lambda *_args, **_kwargs: service)
    monkeypatch.setattr(
        gpt_handler,
        "get_endpoint_config",
        lambda *_args, **_kwargs: SimpleNamespace(
            driver="openai_chat", api_key="key", base_url="http://llm", endpoint_id="builtin"
        ),
    )

    real_run, real_popen = subprocess.run, subprocess.Popen

    def fake_run(command, *args, **kwargs):
        if command[0] == "ffmpeg" and "framecrc" in command:
            return subprocess.CompletedProcess(command, 0, stdout="#tb 0: 1/1\n0, 59, 59, 1, 10, 0x00000000\n", stderr="")
        if command[0] == "ffmpeg":
            pattern = next(arg for arg in command if arg.endswith("tmp_%04d.jpg"))
            for index in range(2):
                _noise_jpeg(pattern % (index + 1), seed=index)
            return subprocess.CompletedProcess(command, 0)
        return real_run(command, *args, **kwargs)

    class FakeMp3Process:
        returncode = 0

        def poll(self):
            return 0

    def fake_popen(command, *args, **kwargs):
        if command[0] == "ffmpeg" and "libmp3lame" in command:
            Path(command[command.index("-y") + 1]).write_bytes(b"mp3")
            return FakeMp3Process()
        return real_popen(command, *args, **kwargs)

    monkeypatch.setattr(subprocess, "run", fake_run)
    monkeypatch.setattr(subprocess, "Popen", fake_popen)

    rec = Recording(task.id, base, video, screenshots_fail)
    rec.described = described
    workspace = workspace_for_task_folder(str(base))
    try:
        yield rec
    finally:
        shutil.rmtree(base, ignore_errors=True)
        get_artifact_store().delete_workspaces([workspace])
        with Session(engine) as session:
            session.exec(delete(TaskJob).where(TaskJob.id == task.id))
            session.commit()


def _run(recording) -> None:
    recording_processor.process_recording_task(
        task_id=recording.task_id,
        file_path=str(recording.video),
        model=MODEL,
        original_filename="lecture.mp4",
        spec=RecordingSpec(sources=("screenshot", "transcript")),
        provider="builtin",
    )


def test_a_failed_transcription_is_retried_with_stt_only(account, upstream, recording):
    upstream.failing = True
    _run(recording)
    assert task_manager.get_task(recording.task_id).status == TaskStatus.FAILED
    assert recording.described == ["frame_00_00", "frame_00_30"]
    failed_calls = len(upstream.calls)
    assert failed_calls == 2  # primary and fallback models both hit the upstream
    assert len(account.usage_events()) == failed_calls
    workspace = workspace_for_task_folder(str(recording.base))
    head = get_artifact_store().head(workspace, "recording.audio", "lecture.mp3")
    assert head.content_ref["type"] == "reference"
    assert head.content_ref["path"] == "lecture.mp3"

    upstream.failing = False
    task_manager.reopen_task(recording.task_id)
    _run(recording)

    assert task_manager.get_task(recording.task_id).status == TaskStatus.COMPLETED
    assert recording.described == ["frame_00_00", "frame_00_30"]
    assert len(upstream.calls) == failed_calls + 1
    events = account.usage_events()
    assert len(events) == len(upstream.calls)
    assert [event.status for event in events].count("success") == 1
    assert get_artifact_store().head(workspace, "recording.audio", "lecture.mp3").version == head.version


def test_a_failed_frame_upload_fails_the_task_and_the_retry_completes(
    account, upstream, recording, failing_storage
):
    marker = recording.base / "frames" / "frames.input.json"

    with failing_storage("PutObject", "frame_00_00.jpg"):
        _run(recording)
    assert task_manager.get_task(recording.task_id).status == TaskStatus.FAILED
    assert not marker.exists()
    assert recording.described == []
    assert upstream.calls == []

    task_manager.reopen_task(recording.task_id)
    _run(recording)

    assert task_manager.get_task(recording.task_id).status == TaskStatus.COMPLETED
    assert marker.exists()
    assert sorted(recording.described) == ["frame_00_00", "frame_00_30"]
    assert len(upstream.calls) == 1


def test_a_failed_screenshot_stage_is_retried_without_stt(account, upstream, recording):
    recording.screenshots_fail["on"] = True
    _run(recording)
    assert task_manager.get_task(recording.task_id).status == TaskStatus.FAILED
    assert len(upstream.calls) == 1
    assert len(account.usage_events()) == 1

    recording.screenshots_fail["on"] = False
    task_manager.reopen_task(recording.task_id)
    _run(recording)

    assert task_manager.get_task(recording.task_id).status == TaskStatus.COMPLETED
    assert len(upstream.calls) == 1
    assert len(account.usage_events()) == 1
    assert sorted(recording.described) == ["frame_00_00", "frame_00_30"]
