"""Paid transcription chunks survive a killed worker and discarded stepwise staging."""

import io
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import uuid
import wave
from collections import Counter
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest
from sqlmodel import Session, delete

from app.core.config import settings
from app.core.db import engine
from app.core.db_models import TaskJob, TokenTransaction, UsageEvent
from app.document_parsing import recording_processor, transcript_pipeline
from app.document_parsing.task_service import TaskType, task_manager
from app.gateway import endpoints, protocols
from app.gateway.errors import UpstreamError
from app.kernel.artifacts import delete_artifact_workspaces, workspace_for_task_folder
from app.llm.endpoint_config_service import EndpointRuntimeConfig
from app.note_generation.stepwise import pipeline
from app.note_generation.stepwise.plan import RegeneratePlan, load_regeneration_context
from app.shared.path_helper import UniversalFileHandler
from app.shared.user_paths import get_user_app_dir
from app.transcription import endpoint_stt_service
from app.transcription.chunks import CHUNK_RESULTS_DIR
from app.transcription.settings_service import TranscriptionSettings

MODEL = "gpt-6-luna"
ALL_CHUNKS = [0, 1, 2, 3, 4]
OLD_VTT = "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nold words\n"


@pytest.fixture
def recording(created_test_user, configured_platform_provider):
    username = created_test_user
    root = Path(get_user_app_dir(username, "tasks"))
    audio = io.BytesIO()
    with wave.open(audio, "wb") as stream:
        stream.setparams((1, 2, 16000, 0, "NONE", "not compressed"))
        stream.writeframes(b"\x00\x00" * 16000 * 9)

    def create(name, *, video=False):
        media = root / name / ("lecture.mp4" if video else "lecture.wav")
        data = audio.getvalue()
        if video:
            data = subprocess.run(
                [
                    "ffmpeg", "-nostdin", "-v", "error", "-f", "lavfi", "-i", "color=s=32x32:r=1:d=9",
                    "-i", "pipe:0", "-c:v", "mpeg4", "-c:a", "aac", "-movflags", "frag_keyframe+empty_moov",
                    "-f", "mp4", "pipe:1",
                ],
                input=data, capture_output=True, check=True,
            ).stdout
        assert UniversalFileHandler.write_bytes(str(media), data, require_s3_sync=True)
        return media

    try:
        yield create
    finally:
        delete_artifact_workspaces([workspace_for_task_folder(str(folder)) for folder in root.iterdir()])
        for relative in UniversalFileHandler.list_tree(str(root)):
            assert UniversalFileHandler.remove(str(root / relative), strict=True)
        shutil.rmtree(root)
        with Session(engine) as session:
            for table in (UsageEvent, TokenTransaction, TaskJob):
                session.exec(delete(table).where(table.clerk_user_id == f"clerk_{username}"))
            session.commit()


def _assert_saved(folder, indices):
    directory = folder / CHUNK_RESULTS_DIR
    expected = [f"chunk_{index:05d}.json" for index in indices]
    assert list(UniversalFileHandler.list_tree(str(directory))) == expected
    for name in expected:
        assert UniversalFileHandler.read_stored(str(directory / name))


def _response(text):
    return {"text": text, "duration": 1.0, "segments": [{"start": 0.0, "end": 0.5, "text": text}]}


_CHILD = """
import sys

from app.core.config import settings
from app.document_parsing.recording_recipes import RecordingInputs, run_transcript, transcript_options
from app.document_parsing.task_specs import TranscriptSpec
from app.gateway import endpoints
from app.llm.endpoint_config_service import EndpointRuntimeConfig
from app.transcription import endpoint_stt_service
from app.transcription.settings_service import TranscriptionSettings
from tests.worker_isolation import isolate_data_dir

isolate_data_dir()
base_url, task_id, clerk_user_id, media_path = sys.argv[1:]
settings.APP_MODE = "local"
endpoint = EndpointRuntimeConfig(
    endpoint_id="whisper",
    display_name="Audio Service",
    driver="openai_chat",
    base_url=base_url,
    models_url="",
    api_key="test-key",
    default_model="whisper-large-v3",
    model_ids=[],
    is_active=True,
)
transcription_settings = TranscriptionSettings(
    endpoint_id="whisper",
    model="whisper-large-v3",
    chunk_seconds=2,
    parallel=2,
)
endpoints.validate_provider_base_url = lambda url, **kwargs: url
endpoints.get_endpoint_config = lambda *args: endpoint
endpoints.read_settings = lambda _uid: transcription_settings
endpoint_stt_service.read_settings = lambda _uid: transcription_settings
run_transcript(
    RecordingInputs(media_path, TranscriptSpec()),
    transcript_options(clerk_user_id=clerk_user_id, task_id=task_id, should_stop=lambda: False),
)
"""


def test_sigkill_retries_only_unsaved_chunks(recording, created_test_user):
    media = recording("interrupted")
    calls = Counter()
    lock = threading.Lock()
    # Occupy every worker so the completed prefix and the untouched tail stay fixed.
    blocked = {2, 3}
    in_flight = threading.Event()
    release = threading.Event()

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            body = self.rfile.read(int(self.headers["Content-Length"]))
            match = re.search(rb'filename="chunk_(\d{5})\.mp3"', body)
            if not match:
                self.send_error(400, "Expected a numbered MP3 chunk")
                return
            index = int(match[1])
            with lock:
                calls[index] += 1
                if blocked.issubset(calls):
                    in_flight.set()
            if index in blocked and not release.is_set():
                if not release.wait(60):
                    self.send_error(408, "Timed out waiting for worker termination")
                return
            data = json.dumps(_response(f"chunk {index}")).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    def create_task(path):
        return task_manager.create_task(
            task_type=TaskType.RECORDING,
            model=MODEL,
            original_filename=path.name,
            clerk_user_id=f"clerk_{created_test_user}",
            short_id=path.parent.name,
        ).id

    def run(task_id, path, *, interrupt=False):
        # The parent owns ffmpeg's scratch space because SIGKILL skips child cleanup.
        with tempfile.TemporaryDirectory() as scratch:
            child = subprocess.Popen(
                [sys.executable, "-u", "-c", _CHILD, url, task_id, f"clerk_{created_test_user}", str(path)],
                cwd=Path(__file__).resolve().parents[2],
                env={**os.environ, "TMPDIR": scratch},
            )
            try:
                if interrupt:
                    deadline = time.monotonic() + 45
                    while not in_flight.wait(0.1):
                        assert child.poll() is None, f"Worker exited before blocking: {child.returncode}"
                        assert time.monotonic() < deadline, f"Timed out waiting for {blocked}: {calls}"
                    _assert_saved(path.parent, [0, 1])
                    child.kill()
                    assert child.wait(timeout=10) == -signal.SIGKILL
                else:
                    assert child.wait(timeout=60) == 0, f"Worker failed for {path}"
            finally:
                if child.poll() is None:
                    child.kill()
                    child.wait(timeout=10)

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        url = f"http://127.0.0.1:{server.server_port}/v1"
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            task_id = create_task(media)
            run(task_id, media, interrupt=True)
            assert calls == Counter([0, 1, *blocked])
            vtt = str(media.parent / "transcription.vtt")
            assert UniversalFileHandler.read_current_file(vtt) is None

            release.set()
            run(task_id, media)
            assert calls == Counter(ALL_CHUNKS + list(blocked))
            _assert_saved(media.parent, [])
            resumed = UniversalFileHandler.read_stored(vtt)
            assert resumed and re.findall(r"chunk (\d)", resumed) == [str(i) for i in ALL_CHUNKS]
        finally:
            release.set()
            server.shutdown()
            thread.join(timeout=10)
            assert not thread.is_alive(), "Fake transcription server did not stop"


@pytest.fixture
def stepwise(recording, created_test_user, monkeypatch, request):
    media = recording("note", video=getattr(request, "param", "audio") == "video")
    folder = media.parent
    username = created_test_user
    clerk_id = f"clerk_{username}"
    UniversalFileHandler.write_checkpoint(str(folder / "note.md"), "# Lecture")
    UniversalFileHandler.write_checkpoint(str(folder / "transcription.vtt"), OLD_VTT)
    monkeypatch.setattr(settings, "APP_MODE", "local")
    endpoint = EndpointRuntimeConfig(
        endpoint_id="whisper",
        display_name="Audio Service",
        driver="openai_chat",
        base_url="http://127.0.0.1:9/v1",
        models_url="",
        api_key="test-key",
        default_model="whisper-large-v3",
        model_ids=[],
        is_active=True,
    )
    transcription_settings = TranscriptionSettings(
        endpoint_id="whisper", model="whisper-large-v3", chunk_seconds=2, parallel=1
    )
    monkeypatch.setattr(endpoints, "get_endpoint_config", lambda *args: endpoint)
    monkeypatch.setattr(endpoints, "read_settings", lambda _uid: transcription_settings)
    monkeypatch.setattr(endpoint_stt_service, "read_settings", lambda _uid: transcription_settings)
    monkeypatch.setattr(endpoints, "validate_provider_base_url", lambda url, **kwargs: url)
    calls = []

    def regenerate(label, *, fail=False):
        calls.clear()

        def upstream(_endpoint, audio_path, **kwargs):
            index = int(Path(audio_path).stem.removeprefix("chunk_"))
            calls.append(index)
            if fail and index == 2:
                raise UpstreamError("chunk rejected", upstream_status=400)
            return _response(f"{label} chunk {index}")

        def dispatch(*, task_folder, task_id, spec, original_filename, model, provider, username, **kwargs):
            assert spec.sources == ("transcript",)
            staging = folder.parent / task_folder
            assert staging == folder / ".stepwise" / task_id
            staged_media = staging / original_filename
            audio = UniversalFileHandler.read_bytes(str(media), strict=True)
            assert audio and UniversalFileHandler.write_bytes(str(staged_media), audio, require_s3_sync=True)
            recording_processor.process_recording_task(
                task_id,
                str(staged_media),
                model,
                original_filename,
                spec=spec,
                provider=provider,
            )

        monkeypatch.setattr(protocols, "audio_transcribe", upstream)
        monkeypatch.setattr(pipeline, "dispatch_recording_task", dispatch)
        ctx = load_regeneration_context(str(folder), clerk_id, username)
        plan = RegeneratePlan.model_validate(
            {
                "steps": [
                    {"id": step.id, "action": "regenerate" if step.id == "transcript" else "keep"}
                    for step in ctx.catalog.steps
                ]
            }
        )
        try:
            pipeline.run_stepwise_regeneration(
                ctx,
                plan,
                model=MODEL,
                username=username,
                clerk_user_id=clerk_id,
                task_id=uuid.uuid4().hex,
                should_stop=lambda: False,
            )
        finally:
            assert not UniversalFileHandler.has_any_files(str(folder / ".stepwise"), strict=True)

    return folder, calls, regenerate


def test_stepwise_reuses_successes_until_the_transcript_is_committed(stepwise):
    folder, calls, regenerate = stepwise
    vtt = str(folder / "transcription.vtt")
    with pytest.raises(pipeline.StepFailed, match=r"could not transcribe the audio \(HTTP 400\)") as failure:
        regenerate("first", fail=True)
    assert "chunk rejected" not in str(failure.value)
    assert failure.value.step_id == "transcript"
    assert calls == [0, 1, 2, 2]
    assert UniversalFileHandler.read_stored(vtt) == OLD_VTT
    _assert_saved(folder, [0, 1])

    regenerate("retry")
    assert calls == [2, 3, 4]
    resumed = UniversalFileHandler.read_stored(vtt)
    assert resumed and re.findall(r"\w+ chunk \d", resumed) == [
        "first chunk 0",
        "first chunk 1",
        "retry chunk 2",
        "retry chunk 3",
        "retry chunk 4",
    ]
    _assert_saved(folder, [])

    regenerate("fresh")
    assert calls == ALL_CHUNKS
    fresh = UniversalFileHandler.read_stored(vtt)
    assert fresh and re.findall(r"\w+ chunk \d", fresh) == [f"fresh chunk {i}" for i in ALL_CHUNKS]
    _assert_saved(folder, [])


def test_stepwise_commit_invalidates_saved_chunks_even_when_cleanup_fails(stepwise, monkeypatch):
    folder, calls, regenerate = stepwise
    monkeypatch.setattr(pipeline, "clear_saved_chunks", lambda folder: None)
    for _ in range(2):
        regenerate("identical")
        assert calls == ALL_CHUNKS
        _assert_saved(folder, ALL_CHUNKS)


@pytest.mark.parametrize("stepwise", ["video"], indirect=True)
def test_stepwise_reconverted_video_reuses_completed_chunks(stepwise, monkeypatch):
    folder, calls, regenerate = stepwise
    conversions = []
    convert = transcript_pipeline.convert_to_mp3

    def track_conversion(task_id, path):
        conversions.append(path)
        return convert(task_id, path)

    monkeypatch.setattr(transcript_pipeline, "convert_to_mp3", track_conversion)
    with pytest.raises(pipeline.StepFailed, match=r"could not transcribe the audio \(HTTP 400\)"):
        regenerate("first", fail=True)
    assert calls == [0, 1, 2, 2]
    _assert_saved(folder, [0, 1])

    regenerate("retry")
    assert len(set(conversions)) == 2
    assert calls == [2, 3, 4]
    _assert_saved(folder, [])
