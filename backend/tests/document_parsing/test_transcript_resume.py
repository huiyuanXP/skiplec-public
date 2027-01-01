"""Recording retries pay only for chunks without a usable transcript."""

from __future__ import annotations

import asyncio
import os
import shutil
import subprocess
import threading
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace

import pytest
from sqlmodel import Session, delete, select

from app.auth.account_export import list_storage_entries
from app.auth.dependencies import CurrentUser
from app.core.config import settings
from app.core.db import engine
from app.core.db_models import TaskJob, TokenTransaction, UsageEvent
from app.document_parsing import recording_processor
from app.document_parsing.recording_recipes import RecordingInputs, run_transcript, transcript_options
from app.document_parsing.task_service import Task, TaskStatus, TaskType, task_manager
from app.document_parsing.task_specs import RecordingSpec, TranscriptSpec
from app.document_parsing.unfinished_folders import unfinished_folders
from app.gateway import endpoints, protocols
from app.gateway.errors import UpstreamError
from app.kernel.artifacts import get_artifact_store, workspace_for_task_folder
from app.llm.endpoint_config_service import EndpointRuntimeConfig
from app.notes import note_cleanup, note_store, operation_routes, search_index, source_materials, trash
from app.shared.path_helper import UniversalFileHandler
from app.shared.s3_service import S3Service
from app.shared.user_paths import get_user_app_dir
from app.transcription import endpoint_stt_service, mistral_stt_service
from app.transcription.settings_service import TranscriptionSettings

MODEL = "gpt-6-luna"
CHUNKS = [f"chunk_{index:05d}.mp3" for index in range(5)]
RESULTS = [name.replace(".mp3", ".json") for name in CHUNKS]
RESULT_DIR = ".artifacts/transcript_chunks"


class Upstream:
    def __init__(self):
        self.calls: list[str] = []
        self.call_ids: list[str] = []
        self.models: list[str] = []
        self.failing: str | None = None
        self.blocked: set[str] = set()
        self.started = threading.Event()
        self.release = threading.Event()
        self.lock = threading.Lock()

    def __call__(self, _endpoint, audio_path, *, call_id, model, **_kwargs):
        name = os.path.basename(audio_path)
        with self.lock:
            self.calls.append(name)
            self.call_ids.append(call_id)
            self.models.append(model)
            if self.blocked and self.blocked.issubset(self.calls):
                self.started.set()
        if name in self.blocked and not self.release.wait(timeout=20):
            raise TimeoutError("Test did not release the blocked chunks")
        if name == self.failing:
            raise UpstreamError("Rejected chunk", upstream_status=400)

        if name == CHUNKS[0]:
            return {"text": "", "segments": [], "duration": 2}
        if name == CHUNKS[1]:
            return {"text": name, "duration": 2}
        return {"text": name, "segments": [{"start": 0.1, "end": 0.8, "text": name}], "duration": 1}


@pytest.fixture
def upstream(monkeypatch, configured_platform_provider):
    stub = Upstream()
    stub.transcription = TranscriptionSettings(
        endpoint_id="whisper",
        model="whisper-large-v3",
        language="en",
        chunk_seconds=2,
        parallel=1,
    )
    monkeypatch.setattr(settings, "APP_MODE", "local")
    monkeypatch.setattr(settings, "MISTRAL_API_KEY", "mistral-key")
    monkeypatch.setattr(settings, "MISTRAL_BASE_URL", "https://audio.example.com/v1")
    monkeypatch.setattr(settings, "MISTRAL_STT_MODEL", "voxtral-primary")
    monkeypatch.setattr(settings, "MISTRAL_STT_FALLBACK_MODEL", "voxtral-fallback")
    monkeypatch.setattr(mistral_stt_service, "MAX_CHUNK_SIZE_BYTES", 1)
    monkeypatch.setattr(mistral_stt_service, "CHUNK_SECONDS", 2)
    for service in (mistral_stt_service, endpoint_stt_service):
        monkeypatch.setattr(service, "time", SimpleNamespace(sleep=lambda _seconds: None))
    endpoint = EndpointRuntimeConfig(
        endpoint_id="whisper",
        display_name="Audio Service",
        driver="openai_chat",
        base_url="https://audio.example.com/v1",
        models_url="",
        api_key="whisper-key",
        default_model="whisper-large-v3",
        model_ids=[],
        is_active=True,
    )
    monkeypatch.setattr(
        endpoints,
        "get_endpoint_config",
        lambda _uid, endpoint_id=None, *_args: replace(endpoint, endpoint_id=endpoint_id or endpoint.endpoint_id),
    )
    monkeypatch.setattr(endpoints, "validate_provider_base_url", lambda base_url: base_url)
    monkeypatch.setattr(endpoints, "read_settings", lambda _uid: stub.transcription)
    monkeypatch.setattr(endpoint_stt_service, "read_settings", lambda _uid: stub.transcription)
    monkeypatch.setattr(protocols, "audio_transcribe", stub)
    return stub


class Recording:
    def __init__(self, user: CurrentUser, folder: Path):
        self.user = user
        self.folder = folder
        self.folder.mkdir()
        self.audio = folder / "lecture.wav"
        self.make_audio(440)
        self.task_id = self.new_task()

    def make_audio(self, frequency: int):
        subprocess.run(
            [
                "ffmpeg", "-nostdin", "-v", "error", "-f", "lavfi",
                "-i", f"sine=frequency={frequency}:duration=9", "-y", str(self.audio),
            ],
            check=True,
        )
        assert UniversalFileHandler.upload_file(str(self.audio))

    def new_task(self) -> str:
        return task_manager.create_task(
            task_type=TaskType.RECORDING,
            model=MODEL,
            original_filename=self.audio.name,
            clerk_user_id=self.user.clerk_user_id,
            short_id=self.folder.name,
        ).id

    def run(self, task_id: str | None = None) -> Task:
        task_id = task_id or self.task_id
        recording_processor.process_recording_task(
            task_id=task_id,
            file_path=str(self.audio),
            model=MODEL,
            original_filename=self.audio.name,
            spec=RecordingSpec(sources=("transcript",)),
            provider="builtin",
        )
        task = task_manager.get_task(task_id, strict=True)
        assert task is not None
        return task

    def retry(self):
        assert task_manager.reopen_task(self.task_id)
        task = self.run()
        assert task.status == TaskStatus.COMPLETED, task.error_message

    def saved(self) -> list[str]:
        return UniversalFileHandler.list_tree(str(self.folder / RESULT_DIR))

    def vtt(self) -> bytes:
        body = UniversalFileHandler.read_bytes(str(self.folder / "transcription.vtt"), strict=True)
        assert body and body.startswith(b"WEBVTT")
        assert [line for line in body.decode().splitlines() if line.startswith("chunk_")] == CHUNKS[1:]
        assert self.saved() == []
        return body

    def usage_events(self) -> list[UsageEvent]:
        with Session(engine) as session:
            return list(
                session.exec(select(UsageEvent).where(UsageEvent.clerk_user_id == self.user.clerk_user_id)).all()
            )


@pytest.fixture
def recording(created_test_user, upstream):
    user = CurrentUser(username=created_test_user, clerk_user_id=f"clerk_{created_test_user}", role="user")
    root = Path(get_user_app_dir(user.username, "tasks"))
    try:
        yield Recording(user, root / "resume")
    finally:
        get_artifact_store().delete_workspaces([workspace_for_task_folder(str(folder)) for folder in root.iterdir()])
        for relative in UniversalFileHandler.list_tree(str(root)):
            assert UniversalFileHandler.remove(str(root / relative), strict=True)
        shutil.rmtree(root)
        search_index.delete_user(user.username)
        with Session(engine) as session:
            for model in (UsageEvent, TokenTransaction, TaskJob):
                session.exec(delete(model).where(model.clerk_user_id == user.clerk_user_id))
            session.commit()


@pytest.mark.parametrize("provider", ["whisper", "mistral"])
def test_retry_reuses_saved_chunks_and_matches_an_uninterrupted_run(recording, upstream, monkeypatch, provider):
    if provider == "mistral":
        monkeypatch.setattr(settings, "APP_MODE", "clerk")
    else:
        monkeypatch.setattr(settings, "APP_MODE", "local")
    upstream.failing = CHUNKS[2]
    assert recording.run().status == TaskStatus.FAILED
    attempts = 2
    assert upstream.calls == CHUNKS[:2] + [CHUNKS[2]] * attempts
    if provider == "mistral":
        assert upstream.models[-2:] == [settings.MISTRAL_STT_MODEL, settings.MISTRAL_STT_FALLBACK_MODEL]
    assert recording.saved() == RESULTS[:2]
    for name in RESULTS[:2]:
        assert UniversalFileHandler.read_stored(str(recording.folder / RESULT_DIR / name))
    assert "transcription.vtt" not in UniversalFileHandler.list_tree(str(recording.folder))

    upstream.failing = None
    recording.retry()
    assert upstream.calls == CHUNKS[:2] + [CHUNKS[2]] * attempts + CHUNKS[2:]
    events = recording.usage_events()
    assert Counter(event.call_id for event in events) == Counter(upstream.call_ids)
    assert sum(event.status == "success" for event in events) == len(CHUNKS)
    assert all(event.purpose == "recording_parse" and event.task_id == recording.task_id for event in events)

    baseline = Recording(recording.user, recording.folder.parent / "uninterrupted")
    upstream.calls.clear()
    assert baseline.run().status == TaskStatus.COMPLETED
    assert upstream.calls == CHUNKS
    assert recording.vtt() == baseline.vtt()


def _run_stage(recording):
    return run_transcript(
        RecordingInputs(str(recording.audio), TranscriptSpec()),
        transcript_options(
            clerk_user_id=recording.user.clerk_user_id,
            task_id=recording.task_id,
            should_stop=lambda: False,
        ),
    )


def _purge(recording):
    user = recording.user
    folder = recording.folder.name
    trash.delete_unfinished_note(user.username, user.clerk_user_id, folder)
    note_cleanup.purge_note(user.username, user.clerk_user_id, folder)


def _purge_again(recording):
    note_cleanup.purge_note(recording.user.username, recording.user.clerk_user_id, recording.folder.name)


def _assert_purged(recording):
    folder = recording.folder
    workspace = workspace_for_task_folder(str(folder))
    store = get_artifact_store()
    assert task_manager.get_task(recording.task_id, strict=True) is None
    for prefix in note_cleanup.task_s3_prefix_candidates(recording.user.username, folder.name):
        assert S3Service().list_files_strict(prefix=prefix) == []
    assert not folder.exists()
    assert store.list_heads(workspace) == []
    assert store.list_artifacts([workspace]) == []
    assert store.list_op_records([workspace]) == []
    tasks = task_manager.get_all_tasks(clerk_user_id=recording.user.clerk_user_id)
    assert unfinished_folders(recording.user.username, tasks, trashed_ids=set()) == []


def test_purge_while_a_chunk_call_is_in_flight_stops_the_next_call_and_the_next_purge_sweeps_the_late_save(
    recording, upstream
):
    upstream.blocked = {CHUNKS[0]}
    with ThreadPoolExecutor(max_workers=1) as pool:
        worker = pool.submit(_run_stage, recording)
        try:
            assert upstream.started.wait(timeout=10)
            _purge(recording)
            _assert_purged(recording)
        finally:
            upstream.release.set()
        error = worker.exception(timeout=10)

    assert upstream.calls == CHUNKS[:1]
    assert isinstance(error, asyncio.CancelledError)
    _purge_again(recording)
    _assert_purged(recording)


@pytest.mark.parametrize(
    ("setting", "value"),
    [
        ("audio", 880),
        ("model", "whisper-large-v3-turbo"),
    ],
)
def test_changed_inputs_invalidate_every_saved_chunk(recording, upstream, monkeypatch, setting, value):
    upstream.failing = CHUNKS[-1]
    assert recording.run().status == TaskStatus.FAILED
    assert upstream.calls == CHUNKS[:4] + [CHUNKS[4], CHUNKS[4]]
    assert recording.saved() == RESULTS[:-1]

    if setting == "audio":
        recording.make_audio(value)
    else:
        upstream.transcription = replace(upstream.transcription, **{setting: value})
    upstream.failing = None
    upstream.calls.clear()
    recording.retry()
    assert upstream.calls == CHUNKS
    recording.vtt()


def test_transcript_upload_retry_needs_no_upstream_calls(recording, upstream, failing_storage):
    with failing_storage("PutObject", "transcription.vtt"):
        task = recording.run()
    assert task.status == TaskStatus.FAILED
    assert task.error_message == "Could not save transcription.vtt; try again later"
    assert upstream.calls == CHUNKS
    assert recording.saved() == RESULTS

    upstream.calls.clear()
    recording.retry()
    assert upstream.calls == []
    recording.vtt()


def test_saved_chunks_are_private_to_transcription(recording, upstream):
    username = recording.user.username
    folder = recording.folder.name
    note_store.save_note(username, folder, "# Lecture\n", source="import", file_name="Lecture.md")
    workspace = workspace_for_task_folder(str(recording.folder))
    store = get_artifact_store()
    artifacts = store.list_artifacts([workspace])
    assert artifacts

    upstream.failing = CHUNKS[2]
    assert recording.run().status == TaskStatus.FAILED
    assert recording.saved() == RESULTS[:2]
    exported = [entry.logical for entry in list_storage_entries(username)]
    assert f"tasks/{folder}/{recording.audio.name}" in exported
    assert all(RESULT_DIR not in path for path in exported)
    materials = source_materials.enumerate_materials(username, folder)
    assert [material.relative_path for material in materials] == [recording.audio.name]
    after = store.list_artifacts([workspace])
    added = [artifact for artifact in after if artifact not in artifacts]
    assert {(artifact.kind, artifact.key) for artifact in added} == {
        ("recording.audio", recording.audio.name)
    }

    copy = operation_routes.duplicate_note(folder, current_user=recording.user)
    copied = UniversalFileHandler.list_tree(str(recording.folder.parent / copy.task_id))
    assert recording.audio.name in copied
    assert all(RESULT_DIR not in path for path in copied)
    assert recording.saved() == RESULTS[:2]
