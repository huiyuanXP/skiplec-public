"""Cancelling a recording parse and retrying reuses the paid transcription call."""

from __future__ import annotations

import asyncio
import json
import threading
from contextlib import contextmanager
from types import SimpleNamespace

import pytest

from app.document_parsing import recording_processor, transcript_pipeline
from app.document_parsing.task_service import TaskStatus
from app.document_parsing.task_specs import RecordingSpec
from app.document_parsing.transcript_pipeline import (
    TRANSCRIPTION_META,
    TRANSCRIPTION_VTT,
    TranscriptSpec,
    transcribe,
)
from app.transcription.chunks import Transcript

OLD_VTT = "WEBVTT\n\n00:00.000 --> 00:02.000\npaid by the first run\n"
RETRY_VTT = "WEBVTT\n\n00:00.000 --> 00:02.000\nretry run\n"


class FakeTaskManager:
    def __init__(self):
        self._stopped: set[str] = set()
        self._guard = threading.Lock()

    def get_task(self, _task_id: str, *, strict: bool = False):
        return SimpleNamespace(clerk_user_id="clerk_local")

    def should_stop(self, task_id: str) -> bool:
        with self._guard:
            return task_id in self._stopped

    def stop(self, task_id: str) -> None:
        with self._guard:
            self._stopped.add(task_id)


class FakeStt:
    """Holds the first STT call until released, then returns or raises as configured."""

    def __init__(self, *, first_error: BaseException | None = None, hold_first: bool = True):
        self.first_error = first_error
        self.hold_first = hold_first
        self.calls: list[str] = []
        self.successes: list[str] = []
        self.first_started = threading.Event()
        self.release_first = threading.Event()
        self._guard = threading.Lock()

    def __call__(self, audio_path, _clerk_user_id, *, attribution, saved=None, should_stop=None, selection=None):
        with self._guard:
            self.calls.append(audio_path)
            call_number = len(self.calls)
        if call_number == 1:
            self.first_started.set()
            if self.hold_first and not self.release_first.wait(timeout=10):
                raise TimeoutError("test did not release the first STT call")
            if self.first_error is not None:
                raise self.first_error
            with self._guard:
                self.successes.append(OLD_VTT)
            return Transcript(OLD_VTT)
        with self._guard:
            self.successes.append(RETRY_VTT)
        return Transcript(RETRY_VTT)


class Worker:
    def __init__(self, task_id: str, audio: str):
        self.task_id = task_id
        self.audio = audio
        self.result = None
        self.error: BaseException | None = None
        self.finished = threading.Event()
        self._thread = threading.Thread(target=self._run, name=f"transcribe-{task_id}", daemon=True)

    def start(self):
        self._thread.start()
        return self

    def _run(self) -> None:
        try:
            self.result = asyncio.run(transcribe(self.task_id, self.audio, TranscriptSpec(), clerk_user_id="clerk_local"))
        except BaseException as exc:
            self.error = exc
        finally:
            self.finished.set()

    def join(self) -> None:
        self._thread.join(timeout=10)
        assert not self._thread.is_alive(), f"worker {self.task_id} did not finish"


@pytest.fixture
def recording(data_tmp_path, monkeypatch):
    audio = data_tmp_path / "lecture.wav"
    audio.write_bytes(b"wav")
    tasks = FakeTaskManager()
    monkeypatch.setattr(transcript_pipeline, "task_manager", tasks)

    lock_attempted = threading.Event()
    real_lock = getattr(transcript_pipeline, "paid_stage_lock", None)
    if real_lock is not None:

        @contextmanager
        def observing_lock(kind, task_folder, *, should_stop=None):
            lock_attempted.set()
            with real_lock(kind, task_folder, should_stop=should_stop):
                yield

        monkeypatch.setattr(transcript_pipeline, "paid_stage_lock", observing_lock)

    def install(stt: FakeStt) -> FakeStt:
        monkeypatch.setattr(transcript_pipeline, "transcribe_audio", stt)
        lock_attempted.clear()
        return stt

    yield SimpleNamespace(
        folder=data_tmp_path,
        audio=str(audio),
        tasks=tasks,
        install=install,
        lock_attempted=lock_attempted,
    )


def test_a_retry_after_cancellation_reuses_the_in_flight_paid_call(recording):
    stt = recording.install(FakeStt())
    old = Worker("old", recording.audio).start()
    try:
        assert stt.first_started.wait(timeout=5)
        recording.tasks.stop("old")
        new = Worker("new", recording.audio).start()
        try:
            recording.lock_attempted.wait(timeout=0.5)
            stt.release_first.set()
            old.join()
            new.join()
        finally:
            stt.release_first.set()
    finally:
        stt.release_first.set()
        old.join()

    assert old.error is None
    assert new.error is None
    assert stt.calls == [recording.audio]
    assert stt.successes == [OLD_VTT]
    assert old.result == new.result
    assert new.result.transcription_path == str(recording.folder / TRANSCRIPTION_VTT)
    assert (recording.folder / TRANSCRIPTION_VTT).read_text(encoding="utf-8") == OLD_VTT
    meta = json.loads((recording.folder / TRANSCRIPTION_META).read_text(encoding="utf-8"))
    assert meta["file"] == TRANSCRIPTION_VTT


def test_a_failed_call_from_the_cancelled_run_is_retried(recording):
    error = RuntimeError("429 Too Many Requests")
    stt = recording.install(FakeStt(first_error=error))
    old = Worker("old", recording.audio).start()
    try:
        assert stt.first_started.wait(timeout=5)
        recording.tasks.stop("old")
        new = Worker("new", recording.audio).start()
        try:
            recording.lock_attempted.wait(timeout=0.5)
            stt.release_first.set()
            old.join()
            new.join()
        finally:
            stt.release_first.set()
    finally:
        stt.release_first.set()
        old.join()

    assert type(old.error) is type(error)
    assert old.error.args == error.args
    assert new.error is None
    assert stt.calls == [recording.audio, recording.audio]
    assert stt.successes == [RETRY_VTT]
    assert new.result.transcription_path == str(recording.folder / TRANSCRIPTION_VTT)
    assert (recording.folder / TRANSCRIPTION_VTT).read_text(encoding="utf-8") == RETRY_VTT
    meta = json.loads((recording.folder / TRANSCRIPTION_META).read_text(encoding="utf-8"))
    assert meta["file"] == TRANSCRIPTION_VTT


def test_cancellation_before_transcription_starts_makes_no_stt_call(recording):
    stt = recording.install(FakeStt(hold_first=False))
    recording.tasks.stop("old")

    with pytest.raises(asyncio.CancelledError):
        asyncio.run(transcribe("old", recording.audio, TranscriptSpec(), clerk_user_id="clerk_local"))

    assert stt.calls == []
    assert not (recording.folder / TRANSCRIPTION_VTT).exists()
    assert not (recording.folder / TRANSCRIPTION_META).exists()


def test_the_retry_wait_keeps_the_event_loop_responsive(recording):
    stt = recording.install(FakeStt())
    old = Worker("old", recording.audio).start()
    outcome: dict = {}
    try:
        assert stt.first_started.wait(timeout=5)

        def run_new() -> None:
            async def main():
                task = asyncio.create_task(transcribe("new", recording.audio, TranscriptSpec(), clerk_user_id="clerk_local"))
                ticks = 0
                while not task.done() and ticks < 20:
                    ticks += 1
                    await asyncio.sleep(0.01)
                finished_before_release = task.done()
                stt.release_first.set()
                result = await asyncio.wait_for(task, timeout=5)
                return ticks, finished_before_release, result

            try:
                outcome["value"] = asyncio.run(main())
            except BaseException as exc:
                outcome["error"] = exc
            finally:
                stt.release_first.set()

        new_thread = threading.Thread(target=run_new, name="transcribe-new", daemon=True)
        new_thread.start()
        new_thread.join(timeout=10)
        old.join()
        assert not new_thread.is_alive()
    finally:
        stt.release_first.set()
        old.join()

    assert "error" not in outcome, outcome.get("error")
    ticks, finished_before_release, result = outcome["value"]
    assert ticks == 20
    assert finished_before_release is False
    assert result.transcription_path == str(recording.folder / TRANSCRIPTION_VTT)
    assert stt.calls == [recording.audio]
    assert (recording.folder / TRANSCRIPTION_VTT).read_text(encoding="utf-8") == OLD_VTT


@pytest.mark.parametrize("screenshot_error", [asyncio.CancelledError(), RuntimeError("vision failed")])
def test_a_cancelled_recording_is_not_reported_as_a_failure(tmp_path, monkeypatch, screenshot_error):
    updates: list[TaskStatus] = []
    captured: list[BaseException] = []
    manager = SimpleNamespace(
        get_task=lambda *_args, **_kwargs: SimpleNamespace(
            clerk_user_id="clerk_local", status=TaskStatus.PROCESSING
        ),
        should_stop=lambda _task_id: True,
        update_task_status=lambda _task_id, status, **_kwargs: updates.append(status),
    )

    def describe(*_args, **_kwargs):
        raise screenshot_error

    async def cancelled(*_args, **_kwargs):
        raise asyncio.CancelledError

    async def prepared(*_args):
        return None

    monkeypatch.setattr(recording_processor, "task_manager", manager)
    monkeypatch.setattr(recording_processor, "capture_error", lambda exc, **_kwargs: captured.append(exc))
    monkeypatch.setattr(recording_processor, "extract_screenshots", lambda *_args: None)
    monkeypatch.setattr(recording_processor, "prepare_transcript", prepared)
    monkeypatch.setattr(recording_processor, "describe_screenshots", describe)
    monkeypatch.setattr(recording_processor, "transcribe", cancelled)

    asyncio.run(
        recording_processor.process_recording_task(
            "task",
            str(tmp_path / "lecture.mp4"),
            "model",
            "lecture.mp4",
            spec=RecordingSpec(sources=("screenshot", "transcript")),
        )
    )

    assert updates[-1] is TaskStatus.CANCELLED
    assert captured == []
