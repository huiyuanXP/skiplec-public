"""Recording and combined parse flows, from the HTTP entry to the processors.

The real routes, dispatchers, Celery task bodies, one-off runner, processors and task store
run. Only external boundaries are faked: object storage, the ffmpeg/ffprobe binaries, the
STT engine and the vision LLM agent.
"""

import base64
import fnmatch
import io
import random
import subprocess
import threading
from collections.abc import Callable
from pathlib import Path
from types import SimpleNamespace

import pytest

pytestmark = pytest.mark.usefixtures("configured_platform_provider")
from PIL import Image
from sqlmodel import Session

from app.core.db import engine
from app.core.db_models import TaskJob
from app.document_parsing import celery_tasks, execution, oneoff_runner, upload_routes
from app.document_parsing import routes as combined_routes
from app.document_parsing.task_service import TaskStatus, TaskType, task_manager
from app.gateway.billing import CallAttribution
from app.gateway.errors import InsufficientBalanceError
from app.kernel.artifacts import get_artifact_store, workspace_for_task_folder
from app.kernel.recipe_runner import RecipeRun
from app.llm.gpt_handler import gpt_handler
from app.shared import path_helper
from app.shared.user_paths import resolve_user_task_folder
from app.transcription import stt_service
from app.transcription.chunks import Transcript

FRAMES_PER_RUN = 4  # 95 s recording; one frame per 30 s


class FakeStore:
    """In-memory object store with the S3Service surface the workers use."""

    bucket_name = "fake-bucket"

    def __init__(self):
        self.objects: dict[str, bytes] = {}

    def upload_file(self, local_path, key, content_type=None, **_kwargs) -> bool:
        self.objects[key] = Path(local_path).read_bytes()
        return True

    def download_file(self, key, local_path, **_kwargs) -> bool:
        if key not in self.objects:
            return False
        Path(local_path).parent.mkdir(parents=True, exist_ok=True)
        Path(local_path).write_bytes(self.objects[key])
        return True

    def get_object_bytes(self, key, **_kwargs) -> bytes | None:
        return self.objects.get(key)

    def put_object_bytes(self, key, data, content_type=None, **_kwargs) -> bool:
        self.objects[key] = data
        return True

    def list_files(self, prefix="", **_kwargs):
        return [{"name": key} for key in self.objects if key.startswith(prefix)]

    def list_files_strict(self, prefix="", **_kwargs):
        return self.list_files(prefix)

    def delete_file(self, key, **_kwargs) -> bool:
        self.objects.pop(key, None)
        return True

    def object_exists(self, _key) -> bool:
        return True

    def keys(self, pattern: str) -> list[str]:
        return sorted(k for k in self.objects if fnmatch.fnmatch(k, pattern))


def _noise_jpeg(path: Path, seed: int) -> None:
    rng = random.Random(seed)
    image = Image.new("L", (64, 64))
    image.putdata([rng.randrange(256) for _ in range(64 * 64)])
    image.convert("RGB").save(path, format="JPEG", quality=95)


class Boundaries:
    """Records what reached the external boundaries."""

    def __init__(self):
        self.ffmpeg_frame_intervals: list[int] = []
        self.mp3_conversions = 0
        self.stt_inputs: list[str] = []
        self.stt_error: Exception | None = None
        self.agent_described: list[tuple[str, str]] = []
        self.agent_error: Exception | None = None
        self.vision_hook: Callable[[], None] | None = None
        self.stt_hook: Callable[[], None] | None = None
        self.stt_attributions: list[CallAttribution] = []
        self.agent_attributions: list[CallAttribution] = []
        self.sent: list[tuple] = []

    def described(self, folder_name: str) -> list[str]:
        """Files the vision model described in the folder (empty when it never ran there)."""
        return [name for folder, name in self.agent_described if folder == folder_name]

    def image_name(self, data: bytes) -> tuple[str, str]:
        matches = [
            path
            for path in self.data_root.rglob("*")
            if path.is_file() and path.suffix.lower() in {".jpg", ".jpeg", ".png"} and path.read_bytes() == data
        ]
        if not matches:
            return "", "?"
        path = min(matches, key=lambda item: (item.parent.name, item.name))
        return path.parent.name, path.name


@pytest.fixture
def boundaries(monkeypatch, tmp_path):
    seen = Boundaries()
    store = FakeStore()
    seen.store = store
    data_root = tmp_path / "data"
    data_root.mkdir()
    seen.data_root = data_root

    monkeypatch.setattr(path_helper, "_DEV_DATA_DIR", str(data_root))
    monkeypatch.setattr(path_helper.UniversalFileHandler, "_get_s3_service", staticmethod(lambda: store))
    monkeypatch.setattr(celery_tasks, "S3Service", lambda *a, **k: store)
    monkeypatch.setattr(upload_routes, "S3Service", lambda *a, **k: store)

    def download(_s3, key, dest_dir, **_kwargs):
        Path(dest_dir).mkdir(parents=True, exist_ok=True)
        local = Path(dest_dir) / Path(key).name
        local.write_bytes(b"input")
        return str(local)

    monkeypatch.setattr(celery_tasks, "_download_to_dir", download)

    real_run, real_popen = subprocess.run, subprocess.Popen

    def fake_run(cmd, *args, **kwargs):
        if cmd[0] == "ffprobe":
            return subprocess.CompletedProcess(cmd, 0, stdout="95.0\n", stderr="")
        if cmd[0] == "ffmpeg" and "framecrc" in cmd:
            return subprocess.CompletedProcess(cmd, 0, stdout="#tb 0: 1/1\n0, 94, 94, 1, 10, 0x00000000\n", stderr="")
        if cmd[0] == "ffmpeg":
            interval = int(cmd[cmd.index("-vf") + 1].partition("fps=1/")[2].partition(":")[0])
            seen.ffmpeg_frame_intervals.append(interval)
            pattern = next(arg for arg in cmd if arg.endswith("tmp_%04d.jpg"))
            for index in range(FRAMES_PER_RUN):
                # frames 0-1 show one slide and frames 2-3 another
                _noise_jpeg(Path(pattern % (index + 1)), seed=index // 2)
            return subprocess.CompletedProcess(cmd, 0)
        return real_run(cmd, *args, **kwargs)

    class FakeMp3Process:
        returncode = 0

        def poll(self):
            return 0

    def fake_popen(cmd, *args, **kwargs):
        if cmd[0] == "ffmpeg" and "libmp3lame" in cmd:
            seen.mp3_conversions += 1
            Path(cmd[cmd.index("-y") + 1]).write_bytes(b"mp3")
            return FakeMp3Process()
        return real_popen(cmd, *args, **kwargs)

    monkeypatch.setattr(subprocess, "run", fake_run)
    monkeypatch.setattr(subprocess, "Popen", fake_popen)

    def fake_stt(audio_path, _clerk_user_id, *, attribution, saved=None, should_stop=None, selection=None):
        seen.stt_attributions.append(attribution)
        if seen.stt_hook:
            seen.stt_hook()
        if seen.stt_error:
            raise seen.stt_error
        seen.stt_inputs.append(audio_path)
        return Transcript("WEBVTT\n\n00:00.000 --> 00:05.000\nhello\n")

    monkeypatch.setattr(stt_service, "transcribe_with_endpoint", fake_stt)
    monkeypatch.setattr(stt_service, "transcribe_with_mistral", fake_stt)

    class FakeVisionModel:
        provider_id = "builtin"

        def generate_response(self, *, messages, model, **kwargs):
            if seen.vision_hook:
                seen.vision_hook()
            if seen.agent_error:
                raise seen.agent_error
            names = []
            for message in messages:
                content = message.get("content")
                if not isinstance(content, list):
                    continue
                for part in content:
                    if part.get("type") == "image_url":
                        data = base64.b64decode(part["image_url"]["url"].split(",", 1)[1])
                        folder, name = seen.image_name(data)
                        names.append(name)
                        seen.agent_described.append((folder, name))
            text = "description of " + ", ".join(names) if names else "description"
            return {
                "choices": [{"message": {"role": "assistant", "content": text}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 100, "completion_tokens": 20},
            }

    def fake_chat_service(_clerk_user_id, _provider_id, _model, _capability, *, attribution, **_kwargs):
        seen.agent_attributions.append(attribution)
        return FakeVisionModel()

    monkeypatch.setattr("app.llm.gpt_handler.get_chat_service", fake_chat_service)
    monkeypatch.setattr(RecipeRun, "_wait_retry", lambda self, attempts, opts: None)
    monkeypatch.setattr(
        gpt_handler,
        "get_endpoint_config",
        lambda *_a, **_k: SimpleNamespace(endpoint_id="builtin"),
    )

    def fake_pdf_to_images(file_path, out_dir, **_kwargs):
        Path(out_dir).mkdir(parents=True, exist_ok=True)
        _noise_jpeg(Path(out_dir) / "page_001.png", seed=99)
        return 1

    monkeypatch.setattr("app.document_parsing.slides_processor.pdf_to_images", fake_pdf_to_images)

    async def no_note(*_args, **_kwargs):
        return None

    monkeypatch.setattr(celery_tasks, "wait_and_generate_note_task", no_note)
    monkeypatch.setattr(celery_tasks.task_registry, "should_dispatch_subtasks", lambda _name: False)
    monkeypatch.setattr(upload_routes, "validate_user_model_access", lambda *_a, **_k: None)
    monkeypatch.setattr(upload_routes, "check_negative_balance", lambda *_a, **_k: None)
    monkeypatch.setattr(combined_routes, "check_negative_balance", lambda *_a, **_k: None)
    monkeypatch.setattr(combined_routes, "_create_pdf_manifest", lambda *_a, **_k: None)

    def fake_save_file(upload, custom_filename, subdir, user):
        folder = subdir.split("/", 1)[1]
        key = f"users/{user}/tasks/{folder}/{custom_filename}"
        store.objects[key] = b"upload"
        return {
            "file_path": str(data_root / f"staged_{custom_filename}"),
            "original_filename": custom_filename,
            "s3_key": key,
            "s3_uploaded": True,
        }

    monkeypatch.setattr(upload_routes, "save_file", fake_save_file)
    monkeypatch.setattr(combined_routes, "save_file", fake_save_file)
    monkeypatch.setattr(upload_routes, "cleanup_temp_file", lambda *_a, **_k: None)
    monkeypatch.setattr(combined_routes, "cleanup_temp_file", lambda *_a, **_k: None)

    task_ids: list[str] = []
    seen.task_ids = task_ids
    yield seen

    with Session(engine) as session:
        for task_id in task_ids:
            job = session.get(TaskJob, task_id)
            if job:
                session.delete(job)
        session.commit()


@pytest.fixture
def api(authenticated_client_with_user, boundaries):
    client, username = authenticated_client_with_user
    boundaries.username = username
    return client


@pytest.fixture(params=["celery", "lambda"])
def backend(request, monkeypatch, boundaries):
    """Select the execution backend and capture what it dispatches."""
    monkeypatch.setattr(execution.settings, "PARSE_EXECUTION_BACKEND", request.param, raising=False)
    monkeypatch.setattr(execution.settings, "NOTE_EXECUTION_BACKEND", "", raising=False)
    monkeypatch.setenv("REDIS_URL", "redis://redis.internal:6379")

    class FakeCeleryApp:
        def send_task(self, name, args=None, kwargs=None, task_id=None):
            boundaries.sent.append(("celery", name, list(args or []), dict(kwargs or {})))

    monkeypatch.setattr(execution, "_get_celery_app", lambda: FakeCeleryApp())
    monkeypatch.setattr(
        execution, "_invoke_lambda", lambda task_id, kind: boundaries.sent.append(("lambda", task_id, kind))
    )
    return request.param


CELERY_TASKS = {
    "process_recording": celery_tasks.celery_process_recording_task,
    "process_slides": celery_tasks.celery_process_slides_task,
    "process_slides_and_recording": celery_tasks.celery_process_slides_and_recording_task,
}


def run_dispatched(boundaries: Boundaries) -> None:
    """Run the parse work the dispatcher handed to the backend, then forget it."""
    sent, boundaries.sent = boundaries.sent, []
    for entry in sent:
        if entry[0] == "celery" and entry[1] in CELERY_TASKS:
            CELERY_TASKS[entry[1]].run(*entry[2], **entry[3])
        elif entry[0] == "lambda" and entry[2] in ("slides", "recording"):
            oneoff_runner.run_oneoff_task(entry[1], entry[2])
    boundaries.sent = []


def assert_completed(task_id: str) -> None:
    task = task_manager.get_task(task_id)
    assert (task.status, task.error_message) == (TaskStatus.COMPLETED, None)


def post_recording(
    client,
    boundaries,
    *,
    sources: str | None = None,
    presigned: bool = False,
    filename: str = "lecture.mp4",
    content_type: str = "video/mp4",
) -> str:
    data = {"model": "gpt-4o-mini"}
    if sources is not None:
        data["selected_sources"] = sources
    kwargs: dict = {}
    if presigned:
        folder = "25-01-01-00-00-abc123"
        key = f"users/{boundaries.username}/tasks/{folder}/{filename}"
        boundaries.store.objects[key] = b"upload"
        data.update({"uploaded_s3_key": key, "uploaded_filename": filename, "task_folder": folder})
    else:
        kwargs["files"] = {"file": (filename, io.BytesIO(b"video"), content_type)}
    response = client.post("/api/file_parser/recording", data=data, **kwargs)
    assert response.status_code == 200, response.text
    boundaries.task_ids.append(response.json()["task_id"])
    return response.json()["task_id"]


def post_combined(client, boundaries, *, sources: str | None = None) -> dict[str, str]:
    data = {"model": "gpt-6-luna"}
    if sources is not None:
        data["selected_sources"] = sources
    response = client.post(
        "/api/file_parser/slides-and-recording",
        data=data,
        files={
            "slides_files": ("slides.pdf", io.BytesIO(b"%PDF"), "application/pdf"),
            "recording_file": ("lecture.mp4", io.BytesIO(b"video"), "video/mp4"),
        },
    )
    assert response.status_code == 200, response.text
    body = response.json()
    boundaries.task_ids.extend([body["slides_task_id"], body["recording_task_id"], body["note_task_id"]])
    return body


class TestCombinedWorkflowWithScreenshots:
    def test_slides_complete_and_the_recording_extracts_frames(self, api, boundaries, backend):
        ids = post_combined(api, boundaries)

        run_dispatched(boundaries)

        assert_completed(ids["slides_task_id"])
        assert_completed(ids["recording_task_id"])
        assert boundaries.ffmpeg_frame_intervals == [30]
        assert len(boundaries.described("frames")) == 2  # 4 frames, 2 distinct slides
        assert len(boundaries.stt_inputs) == 1

        task = task_manager.get_task(ids["slides_task_id"])
        task_folder = resolve_user_task_folder(boundaries.username, task.result["workflow"]["task_folder"])
        workspace = workspace_for_task_folder(task_folder)
        heads = get_artifact_store().list_heads(workspace)
        kinds = {head.kind for head in heads}
        assert {
            "source.slides",
            "source.recording",
            "slides.pages",
            "slides.page_analysis",
            "recording.frame",
            "recording.frames",
            "recording.page_analysis",
            "recording.transcript",
        } <= kinds
        lists = {head.key: head for head in heads if head.kind == "recording.frames"}
        assert set(lists) == {"all", "selected"}
        assert lists["selected"].input_lineage["inputs"]


class TestFrameIntervalDefault:
    @pytest.mark.parametrize("entry", ["inline", "presigned", "combined", "retry"])
    def test_every_entry_samples_one_frame_per_30_seconds(self, api, boundaries, backend, entry):
        if entry == "combined":
            post_combined(api, boundaries)
            run_dispatched(boundaries)
        else:
            task_id = post_recording(api, boundaries, presigned=entry == "presigned")
            if entry == "retry":
                task_manager.update_task_status(task_id, TaskStatus.FAILED, error_message="boom")
                boundaries.sent.clear()
                response = api.post(
                    f"/api/file_parser/task/{task_id}/retry", data={"model": "gpt-6-luna"}
                )
                assert response.status_code == 200, response.text
            run_dispatched(boundaries)

        assert boundaries.ffmpeg_frame_intervals == [30]


class TestRetryOfRowsStoredBeforeTheSpec:
    def test_a_transcript_only_row_without_a_recording_block_stays_transcript_only(self, api, boundaries, backend):
        folder = "25-01-01-00-00-old123"
        key = f"users/{boundaries.username}/tasks/{folder}/lecture.mp4"
        task = task_manager.create_task(
            task_type=TaskType.RECORDING,
            model="gpt-4o-mini",
            original_filename="lecture.mp4",
            clerk_user_id=f"clerk_{boundaries.username}",
            short_id=folder,
        )
        boundaries.task_ids.append(task.id)
        stored_before_the_spec = {
            "workflow": {
                "task_folder": folder,
                "selected_sources": ["transcript"],
                "frame_interval": 2,
                "similarity_threshold": 5,
            },
            "inputs": {"file_key": key, "subtitle_key": None, "selected_sources": ["transcript"]},
        }
        task_manager.update_task_status(
            task.id, TaskStatus.FAILED, error_message="boom", result=stored_before_the_spec
        )

        response = api.post(f"/api/file_parser/task/{task.id}/retry", data={"model": "gpt-6-luna"})
        assert response.status_code == 200, response.text
        run_dispatched(boundaries)

        assert_completed(task.id)
        assert boundaries.ffmpeg_frame_intervals == []
        assert len(boundaries.stt_inputs) == 1


class TestRequestValidation:
    def test_combined_rejects_unknown_sources_before_storing_anything(self, api, boundaries):
        response = api.post(
            "/api/file_parser/slides-and-recording",
            data={"model": "gpt-4o-mini", "selected_sources": "video"},
            files={
                "slides_files": ("slides.pdf", io.BytesIO(b"%PDF"), "application/pdf"),
                "recording_file": ("lecture.mp4", io.BytesIO(b"video"), "video/mp4"),
            },
        )

        assert response.status_code == 400
        assert boundaries.store.objects == {}

    def test_combined_rejects_a_subtitle_without_the_transcript_source(self, api, boundaries):
        response = api.post(
            "/api/file_parser/slides-and-recording",
            data={"model": "gpt-4o-mini", "selected_sources": "screenshot"},
            files={
                "slides_files": ("slides.pdf", io.BytesIO(b"%PDF"), "application/pdf"),
                "recording_file": ("lecture.mp4", io.BytesIO(b"video"), "video/mp4"),
                "subtitle_file": ("lecture.vtt", io.BytesIO(b"WEBVTT"), "text/vtt"),
            },
        )

        assert response.status_code == 400

    def test_a_non_numeric_similarity_threshold_is_a_client_error(self, api, boundaries):
        response = api.post(
            "/api/file_parser/recording",
            data={"model": "gpt-4o-mini", "similarity_threshold": "high"},
            files={"file": ("lecture.mp4", io.BytesIO(b"video"), "video/mp4")},
        )

        assert response.status_code == 400


class TestSelectedSources:
    def test_transcript_only_extracts_no_frames(self, api, boundaries, backend):
        task_id = post_recording(api, boundaries, sources="transcript")

        run_dispatched(boundaries)

        assert_completed(task_id)
        assert boundaries.ffmpeg_frame_intervals == []
        assert boundaries.described("frames") == []
        assert len(boundaries.stt_inputs) == 1

    def test_screenshot_only_runs_no_speech_to_text(self, api, boundaries, backend):
        task_id = post_recording(api, boundaries, sources="screenshot")

        run_dispatched(boundaries)

        assert_completed(task_id)
        assert boundaries.ffmpeg_frame_intervals == [30]
        assert boundaries.mp3_conversions == 0
        assert boundaries.stt_inputs == []
        assert len(boundaries.described("frames")) == 2

    def test_both_sources_run_both_pipelines(self, api, boundaries, backend):
        task_id = post_recording(api, boundaries, sources="transcript,screenshot")

        run_dispatched(boundaries)

        assert_completed(task_id)
        assert boundaries.ffmpeg_frame_intervals == [30]
        assert len(boundaries.described("frames")) == 2
        assert len(boundaries.stt_inputs) == 1
        expected = [CallAttribution("recording_parse", task_id=task_id)]
        assert boundaries.stt_attributions == expected
        assert boundaries.agent_attributions == expected * 2


def test_presigned_recording_registers_source_before_processing(api, boundaries):
    post_recording(api, boundaries, presigned=True)

    workspace = workspace_for_task_folder(
        resolve_user_task_folder(boundaries.username, "25-01-01-00-00-abc123")
    )
    artifact = get_artifact_store().head(workspace, "source.recording", "lecture.mp4")
    assert artifact is not None
    assert artifact.content_ref["type"] == "reference"
    assert artifact.content_ref["path"] == "lecture.mp4"


class TestPipelineFailureIsolation:
    def work_dir(self, boundaries: Boundaries) -> Path:
        (folder,) = (boundaries.data_root / "users" / boundaries.username / "tasks").iterdir()
        return folder

    @pytest.mark.parametrize(
        "error",
        [RuntimeError("stt unavailable"), InsufficientBalanceError("Insufficient token balance for this request")],
    )
    def test_a_failing_transcript_keeps_the_screenshot_result(self, api, boundaries, backend, error):
        boundaries.stt_error = error
        task_id = post_recording(api, boundaries)

        run_dispatched(boundaries)

        task = task_manager.get_task(task_id)
        assert task.status == TaskStatus.FAILED
        assert str(error) in task.error_message
        assert len(boundaries.described("frames")) == 2
        assert len(list((self.work_dir(boundaries) / "frames").glob("frame_*.jpg"))) == 4

    def test_failing_screenshots_keep_the_transcript(self, api, boundaries, backend):
        boundaries.agent_error = RuntimeError("vision model unavailable")
        task_id = post_recording(api, boundaries)

        run_dispatched(boundaries)

        task = task_manager.get_task(task_id)
        assert task.status == TaskStatus.FAILED
        assert "vision model unavailable" in task.error_message
        assert (self.work_dir(boundaries) / "transcription.vtt").read_text().startswith("WEBVTT")


class TestTwoStageLambdaCheckpoints:
    def test_second_stage_resumes_from_the_first_stage_artifacts(self, api, boundaries, monkeypatch):
        monkeypatch.setattr(execution.settings, "PARSE_EXECUTION_BACKEND", "lambda", raising=False)
        monkeypatch.setattr(execution, "_invoke_lambda", lambda task_id, kind: None)
        task_id = post_recording(api, boundaries)

        oneoff_runner.run_oneoff_task(task_id, "recording", stop_after_cpu=True)

        task = task_manager.get_task(task_id)
        assert task.status == TaskStatus.PROCESSING
        assert task.current_step == "cpu_done_awaiting_io"
        assert boundaries.ffmpeg_frame_intervals == [30]
        assert boundaries.mp3_conversions == 1
        assert boundaries.stt_inputs == []
        assert boundaries.agent_attributions == []
        assert boundaries.described("frames") == []
        assert task.progress == 40
        assert boundaries.store.keys(f"users/{boundaries.username}/tasks/*/lecture.mp3")

        oneoff_runner.run_oneoff_task(task_id, "recording")

        assert_completed(task_id)
        assert boundaries.ffmpeg_frame_intervals == [30]  # no second extraction
        assert boundaries.mp3_conversions == 1  # no second conversion
        assert len(boundaries.stt_inputs) == 1
        assert len(boundaries.described("frames")) == 2


class TestConcurrentSources:
    def test_both_sources_are_in_flight_at_the_same_time(self, api, boundaries, backend):
        gate = threading.Barrier(2, timeout=10)
        entered = threading.Event()
        lock = threading.Lock()

        def vision_gate():
            with lock:
                first = not entered.is_set()
                entered.set()
            if first:
                gate.wait()

        boundaries.vision_hook = vision_gate
        boundaries.stt_hook = gate.wait
        task_id = post_recording(api, boundaries, sources="transcript,screenshot")

        run_dispatched(boundaries)

        assert_completed(task_id)
        assert len(boundaries.described("frames")) == 2
        assert len(boundaries.stt_inputs) == 1


class TestCancellation:
    @pytest.mark.parametrize("cancelled", ["screenshots", "transcript"])
    def test_cancelling_either_source_cancels_the_task(self, api, boundaries, backend, cancelled):
        task_id = post_recording(api, boundaries, sources="transcript,screenshot")

        def cancel():
            task_manager.update_task_status(task_id, TaskStatus.CANCELLED)

        if cancelled == "screenshots":
            boundaries.vision_hook = cancel
        else:
            boundaries.stt_hook = cancel

        run_dispatched(boundaries)

        assert task_manager.get_task(task_id).status == TaskStatus.CANCELLED


class TestRecordingWithoutFrames:
    def test_an_audio_recording_writes_no_pages_and_no_frame_dir(self, api, boundaries, backend):
        task_id = post_recording(
            api, boundaries, sources="screenshot", filename="lecture.wav", content_type="audio/wav"
        )

        run_dispatched(boundaries)

        assert_completed(task_id)
        task = task_manager.get_task(task_id)
        assert "frame_dir" not in task.result
        assert boundaries.described("frames") == []
        assert boundaries.agent_attributions == []
        assert boundaries.store.keys(f"users/{boundaries.username}/tasks/*/frames/all_pages.json") == []
