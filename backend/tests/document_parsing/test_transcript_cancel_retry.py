"""Cancelling a recording parse and retrying reuses the paid transcription work."""

from __future__ import annotations

import asyncio
import io
import json
import re
import threading
import wave
from contextlib import contextmanager
from types import SimpleNamespace

import pytest

from app.core.config import settings
from app.document_parsing import recording_processor, transcript_pipeline
from app.document_parsing.recording_recipes import RecordingInputs, run_transcript, transcript_options
from app.document_parsing.task_service import TaskStatus
from app.document_parsing.task_specs import RecordingSpec, TranscriptSpec
from app.document_parsing.transcript_pipeline import TRANSCRIPTION_META, TRANSCRIPTION_VTT
from app.kernel import recipe_runner
from app.transcription import endpoint_stt_service
from app.transcription.chunks import CHUNK_RESULTS_DIR, Transcript
from app.transcription.settings_service import TranscriptionSelection

FIRST_VTT = "WEBVTT\n\n00:00.000 --> 00:02.000\npaid by the first run\n"
RETRY_VTT = "WEBVTT\n\n00:00.000 --> 00:02.000\nretry run\n"


class FakeTaskManager:
    def __init__(self):
        self._stopped: set[str] = set()
        self._deleted: set[str] = set()
        self._guard = threading.Lock()

    def get_task(self, task_id: str, *, strict: bool = False):
        with self._guard:
            if task_id in self._deleted:
                return None
        return SimpleNamespace(clerk_user_id="clerk_local", status=TaskStatus.PROCESSING)

    def should_stop(self, task_id: str) -> bool:
        with self._guard:
            return task_id in self._stopped

    def stop(self, task_id: str) -> None:
        with self._guard:
            self._stopped.add(task_id)

    def delete(self, task_id: str) -> None:
        with self._guard:
            self._deleted.add(task_id)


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
                self.successes.append(FIRST_VTT)
            return Transcript(FIRST_VTT)
        with self._guard:
            self.successes.append(RETRY_VTT)
        return Transcript(RETRY_VTT)


class Worker:
    def __init__(self, task_id: str, recording):
        self.task_id = task_id
        self.recording = recording
        self.result = None
        self.error: BaseException | None = None
        self.finished = threading.Event()
        self._thread = threading.Thread(target=self._run, name=f"transcribe-{task_id}", daemon=True)

    def start(self):
        self._thread.start()
        return self

    def _run(self) -> None:
        try:
            self.result = self.recording.run(self.task_id)
        except BaseException as exc:
            self.error = exc
        finally:
            self.finished.set()

    def join(self) -> None:
        self._thread.join(timeout=20)
        assert not self._thread.is_alive(), f"worker {self.task_id} did not finish"


def _chunk_response(index: int):
    text = f"chunk {index}"
    return {"text": text, "duration": 1.0, "segments": [{"start": 0.0, "end": 0.5, "text": text}]}


@pytest.fixture
def recording(data_tmp_path, monkeypatch):
    audio = data_tmp_path / "lecture.wav"
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as stream:
        stream.setparams((1, 2, 16000, 0, "NONE", "not compressed"))
        stream.writeframes(b"\x00\x00" * 16000 * 9)
    audio.write_bytes(buffer.getvalue())

    monkeypatch.setattr(settings, "APP_MODE", "local")
    tasks = FakeTaskManager()
    monkeypatch.setattr(transcript_pipeline, "task_manager", tasks)
    endpoint = SimpleNamespace(
        provider_id="whisper",
        model="whisper-large-v3",
        display_name="Audio Service",
        base_url="http://127.0.0.1:9/v1",
    )
    monkeypatch.setattr(endpoint_stt_service, "resolve_stt_endpoint", lambda *args, **kwargs: endpoint)
    selection = TranscriptionSelection(
        endpoint_id="whisper", model="whisper-large-v3", chunk_seconds=2, parallel=1
    )

    lock_waiting = threading.Event()
    real_lock = recipe_runner.paid_stage_lock

    @contextmanager
    def observing_lock(kind, task_folder, *, should_stop=None, wait=True):
        if wait:
            lock_waiting.set()
        with real_lock(kind, task_folder, should_stop=should_stop, wait=wait):
            yield

    monkeypatch.setattr(recipe_runner, "paid_stage_lock", observing_lock)

    def run(task_id: str):
        options = transcript_options(
            clerk_user_id="clerk_local",
            task_id=task_id,
            should_stop=lambda: tasks.should_stop(task_id),
        )
        inputs = RecordingInputs(str(audio), TranscriptSpec(transcription=selection))
        return run_transcript(inputs, options)

    def install_stt(stt: FakeStt) -> FakeStt:
        monkeypatch.setattr(transcript_pipeline, "transcribe_audio", stt)
        lock_waiting.clear()
        return stt

    def serve(upstream) -> None:
        def gateway(_clerk_user_id, path, **_kwargs):
            index = int(path.rsplit("/", 1)[-1].removeprefix("chunk_").removesuffix(".mp3"))
            return upstream(index, path)

        monkeypatch.setattr(endpoint_stt_service, "gateway_transcribe_audio", gateway)
        lock_waiting.clear()

    def saved_chunks() -> list[str]:
        directory = data_tmp_path / CHUNK_RESULTS_DIR
        if not directory.exists():
            return []
        return sorted(path.name for path in directory.iterdir())

    yield SimpleNamespace(
        folder=data_tmp_path,
        audio=str(audio),
        tasks=tasks,
        selection=selection,
        run=run,
        install_stt=install_stt,
        serve=serve,
        saved_chunks=saved_chunks,
        lock_waiting=lock_waiting,
    )


def test_a_retry_after_cancellation_requests_only_missing_chunks(recording):
    calls: list[int] = []
    guard = threading.Lock()
    chunk_one_started = threading.Event()
    release_cancelled = threading.Event()
    chunk_two_started = threading.Event()
    release_retry = threading.Event()

    def upstream(index, _path):
        with guard:
            calls.append(index)
        if index == 1:
            chunk_one_started.set()
            assert release_cancelled.wait(timeout=20)
        if index == 2:
            chunk_two_started.set()
            assert release_retry.wait(timeout=20)
        return _chunk_response(index)

    recording.serve(upstream)
    cancelled = Worker("first", recording).start()
    try:
        assert chunk_one_started.wait(timeout=20)
        assert recording.saved_chunks() == ["chunk_00000.json"]
        recording.tasks.stop("first")
        retry = Worker("retry", recording).start()
        try:
            assert recording.lock_waiting.wait(timeout=20)
            assert calls == [0, 1]
            assert not retry.finished.is_set()
            release_cancelled.set()
            cancelled.join()
            assert isinstance(cancelled.error, asyncio.CancelledError)
            assert recording.saved_chunks() == ["chunk_00000.json", "chunk_00001.json"]
            assert chunk_two_started.wait(timeout=20)
            assert calls == [0, 1, 2]
            release_retry.set()
            retry.join()
        finally:
            release_cancelled.set()
            release_retry.set()
    finally:
        release_cancelled.set()
        release_retry.set()
        cancelled.join()

    assert retry.error is None
    assert calls == [0, 1, 2, 3, 4]
    assert recording.saved_chunks() == []
    transcript = (recording.folder / TRANSCRIPTION_VTT).read_text(encoding="utf-8")
    assert re.findall(r"chunk \d", transcript) == [f"chunk {index}" for index in range(5)]
    meta = json.loads((recording.folder / TRANSCRIPTION_META).read_text(encoding="utf-8"))
    assert meta["file"] == TRANSCRIPTION_VTT


def test_a_failed_call_from_the_cancelled_run_is_retried(recording):
    error = RuntimeError("429 Too Many Requests")
    stt = recording.install_stt(FakeStt(first_error=error))
    cancelled = Worker("first", recording).start()
    try:
        assert stt.first_started.wait(timeout=20)
        recording.tasks.stop("first")
        retry = Worker("retry", recording).start()
        try:
            assert recording.lock_waiting.wait(timeout=20)
            stt.release_first.set()
            cancelled.join()
            retry.join()
        finally:
            stt.release_first.set()
    finally:
        stt.release_first.set()
        cancelled.join()

    assert type(cancelled.error) is type(error)
    assert cancelled.error.args == error.args
    assert retry.error is None
    assert stt.calls == [recording.audio, recording.audio]
    assert stt.successes == [RETRY_VTT]
    assert retry.result.transcription_path == str(recording.folder / TRANSCRIPTION_VTT)
    assert (recording.folder / TRANSCRIPTION_VTT).read_text(encoding="utf-8") == RETRY_VTT
    meta = json.loads((recording.folder / TRANSCRIPTION_META).read_text(encoding="utf-8"))
    assert meta["file"] == TRANSCRIPTION_VTT


def test_cancellation_before_transcription_starts_makes_no_stt_call(recording):
    stt = recording.install_stt(FakeStt(hold_first=False))
    recording.tasks.stop("first")

    with pytest.raises(asyncio.CancelledError):
        recording.run("first")

    assert stt.calls == []
    assert not (recording.folder / TRANSCRIPTION_VTT).exists()
    assert not (recording.folder / TRANSCRIPTION_META).exists()


def test_a_task_deleted_while_waiting_for_the_lock_stops_the_run(recording):
    calls: list[int] = []
    guard = threading.Lock()
    in_flight = threading.Event()
    release = threading.Event()

    def upstream(index, _path):
        with guard:
            calls.append(index)
        if index == 0:
            in_flight.set()
            assert release.wait(timeout=20)
        return _chunk_response(index)

    recording.serve(upstream)
    cancelled = Worker("first", recording).start()
    try:
        assert in_flight.wait(timeout=20)
        retry = Worker("retry", recording).start()
        try:
            assert recording.lock_waiting.wait(timeout=20)
            assert not retry.finished.is_set()
            recording.tasks.delete("retry")
            retry.join()
            assert isinstance(retry.error, asyncio.CancelledError)
            assert calls == [0]
            assert not cancelled.finished.is_set()
        finally:
            release.set()
            cancelled.join()
    finally:
        release.set()
        cancelled.join()

    assert cancelled.error is None
    assert calls == [0, 1, 2, 3, 4]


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

    def run_screenshots(_inputs, _options, *, until=None, given=None):
        assert until == "extract"
        raise screenshot_error

    def run_transcript(_inputs, _options, *, until=None, given=None):
        if until == "extract_audio":
            return None
        assert until is None
        raise asyncio.CancelledError

    monkeypatch.setattr(recording_processor, "task_manager", manager)
    monkeypatch.setattr(recording_processor, "capture_error", lambda exc, **_kwargs: captured.append(exc))
    monkeypatch.setattr(recording_processor, "run_screenshots", run_screenshots)
    monkeypatch.setattr(recording_processor, "run_transcript", run_transcript)

    recording_processor.process_recording_task(
        "task",
        str(tmp_path / "lecture.mp4"),
        "model",
        "lecture.mp4",
        spec=RecordingSpec(sources=("screenshot", "transcript")),
    )

    assert updates[-1] is TaskStatus.CANCELLED
    assert captured == []
