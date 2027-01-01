"""Screenshot pipeline: extraction checkpoint, dedup, and describing only the kept frames."""

import base64
import io
import json
import random
import subprocess
from pathlib import Path
from types import SimpleNamespace

import pytest
from PIL import Image

from app.core.config import settings
from app.document_parsing.helpers import frame_splitter
from app.document_parsing.image_descriptions import Selection, image_options
from app.document_parsing.recording_recipes import RecordingInputs, run_screenshots
from app.document_parsing.screenshot_pipeline import (
    FRAMES_MARKER,
    extract_screenshots,
)
from app.document_parsing.sidenote_handler import dedup_frames
from app.document_parsing.task_specs import DEFAULT_FRAME_INTERVAL_SECONDS, ScreenshotSpec
from app.kernel.artifact_legacy import record_frame_lists
from app.kernel.artifacts import (
    get_artifact_store,
    read_json_artifact,
    stale_artifacts,
    workspace_for_task_folder,
)
from app.llm.gpt_handler import gpt_handler
from app.shared.logger import console_handler
from app.shared.path_helper import StorageReadError, StorageWriteError, UniversalFileHandler


def _noise_jpeg(path, seed, quality=95):
    rng = random.Random(seed)
    image = Image.new("L", (64, 64))
    image.putdata([rng.randrange(256) for _ in range(64 * 64)])
    image.convert("RGB").save(path, format="JPEG", quality=quality)


class FakeVisionModel:
    """The vision LLM boundary: records which frames it was asked to describe."""

    provider_id = "builtin"

    def __init__(self, root: Path):
        self.root = root
        self.described: list[str] = []
        self.tokens = 42

    def _name(self, data: bytes) -> str:
        matches = [
            path
            for path in self.root.rglob("*")
            if path.is_file() and path.suffix.lower() in {".jpg", ".jpeg", ".png"} and path.read_bytes() == data
        ]
        return min(matches, key=lambda path: path.name).name if matches else "?"

    def generate_response(self, *, messages, model, **kwargs):
        names = []
        for message in messages:
            content = message.get("content")
            if not isinstance(content, list):
                continue
            for part in content:
                if part.get("type") == "image_url":
                    url = part["image_url"]["url"]
                    data = base64.b64decode(url.split(",", 1)[1])
                    name = self._name(data)
                    names.append(name)
                    self.described.append(name)
        text = f"text of {names[0]}" if names else "text"
        return {
            "choices": [{"message": {"role": "assistant", "content": text}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": self.tokens - 2, "completion_tokens": 2},
        }


@pytest.fixture
def agent(monkeypatch, data_tmp_path):
    model = FakeVisionModel(Path(data_tmp_path))
    monkeypatch.setattr(settings, "PICTURE_AGENT_MAX_CONCURRENCY", 1)
    monkeypatch.setattr("app.llm.gpt_handler.get_chat_service", lambda *_args, **_kwargs: model)
    monkeypatch.setattr(
        gpt_handler,
        "get_endpoint_config",
        lambda *_args, **_kwargs: SimpleNamespace(endpoint_id="builtin"),
    )
    return model


def _describe(frame_dir, spec=ScreenshotSpec()):
    folder = Path(frame_dir)
    frames = sorted(str(path) for path in folder.glob("frame_*.jpg"))
    inputs = RecordingInputs(str(folder.parent / "lecture.mp4"), spec)
    options = image_options(clerk_user_id="owner", task_id="t1", model="m", provider="builtin")
    return run_screenshots(inputs, options, given={"extract": (frames, True)})


@pytest.fixture
def frame_dir(data_tmp_path):
    folder = data_tmp_path / "task" / "frames"
    folder.mkdir(parents=True)
    return folder


def test_only_non_duplicate_frames_are_described_and_all_frame_files_stay(frame_dir, agent):
    # Two slides, each on screen for two samples
    for name, seed in [("00_00", 1), ("00_30", 1), ("01_00", 2), ("01_30", 2)]:
        _noise_jpeg(frame_dir / f"frame_{name}.jpg", seed)

    result = _describe(frame_dir)

    assert agent.described == ["frame_00_00.jpg", "frame_01_00.jpg"]
    assert sorted(p.name for p in frame_dir.glob("frame_*.jpg")) == [
        "frame_00_00.jpg",
        "frame_00_30.jpg",
        "frame_01_00.jpg",
        "frame_01_30.jpg",
    ]
    assert result.folder == str(frame_dir)
    assert result.total_tokens == 2 * 42
    assert result.failed_images == []
    assert result.warnings == []


def test_the_spec_threshold_decides_what_counts_as_a_repeat(frame_dir, agent):
    for name, seed in [("00_00", 1), ("00_30", 2), ("01_00", 3)]:
        _noise_jpeg(frame_dir / f"frame_{name}.jpg", seed)

    _describe(frame_dir, ScreenshotSpec(similarity_threshold=64))  # every frame is within 64 bits of the first

    assert agent.described == ["frame_00_00.jpg"]


def test_duplicate_files_stay_but_only_selected_are_described_and_indexed(frame_dir, agent):
    from app.note_generation.chaptered.source_index import build_source_index
    for name, seed in [("00_00", 1), ("00_30", 1), ("01_00", 2), ("01_30", 2)]:
        _noise_jpeg(frame_dir / f"frame_{name}.jpg", seed)

    result = _describe(frame_dir)

    assert result.total_tokens == 2 * 42
    assert sorted(path.name for path in frame_dir.glob("frame_*.jpg")) == [
        "frame_00_00.jpg",
        "frame_00_30.jpg",
        "frame_01_00.jpg",
        "frame_01_30.jpg",
    ]
    assert agent.described == ["frame_00_00.jpg", "frame_01_00.jpg"]
    all_pages = json.loads((frame_dir / "all_pages.json").read_text(encoding="utf-8"))
    assert list(all_pages) == ["frame_00_00", "frame_01_00"]
    index = build_source_index(str(frame_dir.parent))
    assert [item.key for item in index.items] == ["frame_00_00", "frame_01_00"]


def test_an_empty_frame_folder_calls_no_model(tmp_path, agent):
    result = _describe(tmp_path)

    assert agent.described == []
    assert result.folder is None
    assert result.artifact is None
    assert result.total_tokens == 0
    assert result.failed_images == []
    assert result.warnings == []
    assert not (tmp_path / "all_pages.json").exists()
    assert not (tmp_path / "frames").exists()


def _video(path: Path, content: bytes = b"video") -> str:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(content)
    return str(path)


def _fake_ffmpeg(monkeypatch, frames: int | list[int] = 2):
    commands: list[list[str]] = []
    counts = [frames] if isinstance(frames, int) else list(frames)

    def fake_run(command, **_kwargs):
        count = counts[min(len(commands), len(counts) - 1)]
        if "framecrc" in command:
            duration = count * 30
            output = f"#tb 0: 1/1\n0, {duration - 1}, {duration - 1}, 1, 10, 0x00000000\n"
            return subprocess.CompletedProcess(command, 0, stdout=output, stderr="")
        commands.append(command)
        pattern = next(arg for arg in command if arg.endswith("tmp_%04d.jpg"))
        for index in range(count):
            _noise_jpeg(pattern % (index + 1), seed=index)
        return subprocess.CompletedProcess(command, 0)

    monkeypatch.setattr(subprocess, "run", fake_run)
    return commands


def test_extraction_samples_at_the_spec_interval(data_tmp_path, monkeypatch):
    commands = _fake_ffmpeg(monkeypatch)
    video = _video(data_tmp_path / "lecture.mp4")
    frames = data_tmp_path / "frames"

    extract_screenshots(video, str(frames), ScreenshotSpec(frame_interval_seconds=45))

    assert "tpad=stop=-1:stop_mode=clone,fps=1/45:start_time=0:round=up" in commands[0]
    assert sorted(p.name for p in frames.glob("frame_*.jpg")) == ["frame_00_00.jpg", "frame_00_45.jpg"]
    assert (frames / FRAMES_MARKER).exists()


def test_extraction_reuses_frames_for_the_same_video(data_tmp_path, monkeypatch):
    commands = _fake_ffmpeg(monkeypatch)
    video = _video(data_tmp_path / "lecture.mp4")
    frames = data_tmp_path / "frames"

    extract_screenshots(video, str(frames), ScreenshotSpec())
    extract_screenshots(video, str(frames), ScreenshotSpec())

    assert len(commands) == 1
    assert sorted(p.name for p in frames.glob("frame_*.jpg")) == ["frame_00_00.jpg", "frame_00_30.jpg"]


def test_frames_without_a_marker_are_extracted_again(data_tmp_path, monkeypatch):
    commands = _fake_ffmpeg(monkeypatch)
    video = _video(data_tmp_path / "lecture.mp4")
    frames = data_tmp_path / "frames"
    frames.mkdir()
    _noise_jpeg(frames / "frame_00_00.jpg", 1)

    extract_screenshots(video, str(frames), ScreenshotSpec())

    assert len(commands) == 1
    assert (frames / FRAMES_MARKER).exists()


def test_changing_the_video_replaces_the_frames(data_tmp_path, monkeypatch):
    commands = _fake_ffmpeg(monkeypatch, frames=[2, 1])
    video_path = data_tmp_path / "lecture.mp4"
    video = _video(video_path)
    frames = data_tmp_path / "frames"

    extract_screenshots(video, str(frames), ScreenshotSpec())
    _video(video_path, b"other video")
    extract_screenshots(video, str(frames), ScreenshotSpec())

    assert len(commands) == 2
    assert sorted(p.name for p in frames.glob("frame_*.jpg")) == ["frame_00_00.jpg"]


def test_changing_the_interval_reextracts_the_frames(data_tmp_path, monkeypatch):
    commands = _fake_ffmpeg(monkeypatch)
    video = _video(data_tmp_path / "lecture.mp4")
    frames = data_tmp_path / "frames"

    extract_screenshots(video, str(frames), ScreenshotSpec(frame_interval_seconds=30))
    extract_screenshots(video, str(frames), ScreenshotSpec(frame_interval_seconds=45))

    assert len(commands) == 2
    assert "tpad=stop=-1:stop_mode=clone,fps=1/45:start_time=0:round=up" in commands[1]
    assert sorted(p.name for p in frames.glob("frame_*.jpg")) == ["frame_00_00.jpg", "frame_00_45.jpg"]


def test_an_interrupted_upload_is_redone_in_full_on_retry(data_tmp_path, monkeypatch):
    commands = _fake_ffmpeg(monkeypatch)
    video = _video(data_tmp_path / "lecture.mp4")
    frames = data_tmp_path / "frames"
    real_upload = UniversalFileHandler.upload_file
    state = {"failing": True, "calls": 0}

    def flaky_upload(path, content_type=None):
        if state["failing"]:
            state["calls"] += 1
            if state["calls"] == 2:
                return False
        return real_upload(path, content_type=content_type)

    monkeypatch.setattr(UniversalFileHandler, "upload_file", staticmethod(flaky_upload))

    with pytest.raises(StorageWriteError):
        extract_screenshots(video, str(frames), ScreenshotSpec())
    assert not (frames / FRAMES_MARKER).exists()
    assert sorted(p.name for p in frames.glob("frame_*.jpg")) == ["frame_00_00.jpg", "frame_00_30.jpg"]

    state["failing"] = False
    extract_screenshots(video, str(frames), ScreenshotSpec())

    assert len(commands) == 2
    assert sorted(p.name for p in frames.glob("frame_*.jpg")) == ["frame_00_00.jpg", "frame_00_30.jpg"]
    assert (frames / FRAMES_MARKER).exists()


def test_an_audio_input_has_no_frames_to_extract(tmp_path, monkeypatch):
    commands = _fake_ffmpeg(monkeypatch)

    extract_screenshots(str(tmp_path / "lecture.mp3"), str(tmp_path / "frames"), ScreenshotSpec())

    assert commands == []
    assert not (tmp_path / "frames").exists()


def test_an_ffmpeg_failure_is_raised(data_tmp_path, monkeypatch):
    video = _video(data_tmp_path / "lecture.mp4")
    frames = data_tmp_path / "frames"

    def failing_run(command, **_kwargs):
        raise subprocess.CalledProcessError(1, command, stderr="Invalid data found")

    monkeypatch.setattr(subprocess, "run", failing_run)

    with pytest.raises(RuntimeError, match="The recording cannot be read") as raised:
        extract_screenshots(video, str(frames), ScreenshotSpec())
    assert "Invalid data found" not in str(raised.value)
    assert not (frames / FRAMES_MARKER).exists()
    assert not list(frames.glob("*.jpg"))


def test_a_truncated_video_keeps_old_frames_marker_and_descriptions_then_a_full_video_replaces_the_frames(
    data_tmp_path, monkeypatch
):
    video_path = data_tmp_path / "Private lecture.mp4"
    video = _video(video_path, b"cut video")
    frames = data_tmp_path / "frames"
    frames.mkdir()
    old_files = {
        "frame_00_00.jpg": b"old frame",
        "frame_09_00.jpg": b"old extra frame",
        FRAMES_MARKER: b'{"input_sha256": "old"}',
        "all_pages.json": b'{"frame_00_00": {"detailed_markdown": "old"}}',
        "frame_00_00.json": b'{"detailed_markdown": "old", "input_sha256": "old"}',
    }
    for name, content in old_files.items():
        (frames / name).write_bytes(content)
    stream = io.StringIO()
    monkeypatch.setattr(console_handler, "stream", stream)

    def truncated_run(command, **_kwargs):
        if "framecrc" in command:
            return subprocess.CompletedProcess(
                command,
                0,
                stdout="#tb 0: 1/1\n0, 35, 35, 1, 10, 0x00000000, F=0x2\n",
                stderr=(
                    f"{video_path}: [h264 @ 0x1234] Invalid NAL unit size (1125 > 981)\n"
                    "[mov,mp4,m4a,3gp,3g2,mj2 @ 0x5678] stream 0, offset 0x3b349: partial file\n"
                ),
            )
        if command[0] == "ffprobe":
            return subprocess.CompletedProcess(command, 0, stdout="60.0\n", stderr=f"{video_path.name}: damaged")
        raise AssertionError(f"unexpected command {command}")

    monkeypatch.setattr(subprocess, "run", truncated_run)
    with pytest.raises(RuntimeError) as raised:
        extract_screenshots(video, str(frames), ScreenshotSpec())
    message = str(raised.value)
    assert "36.000s readable, expected 60.000s" in message
    assert "Re-export the recording or upload the complete file." in message
    assert "[h264" not in message
    assert "partial file" not in message
    assert str(video_path) not in message
    assert {name: (frames / name).read_bytes() for name in old_files} == old_files
    assert sorted(path.name for path in frames.iterdir()) == sorted(old_files)
    line = stream.getvalue()
    event = json.loads(line)
    assert "[h264" in event["stderr"] and "partial file" in event["stderr"]
    assert event["probe_stderr"] == "[redacted]: damaged"
    assert event["expected_seconds"] == 60 and event["readable_seconds"] == 36
    assert str(data_tmp_path) not in line and "Private" not in line and "lecture.mp4" not in line
    assert not any(path.name.startswith(".skiplec-") for path in data_tmp_path.iterdir())

    _fake_ffmpeg(monkeypatch, frames=1)
    _video(video_path, b"complete video")
    extract_screenshots(video, str(frames), ScreenshotSpec())

    assert sorted(path.name for path in frames.glob("frame_*.jpg")) == ["frame_00_00.jpg"]
    assert (frames / FRAMES_MARKER).exists()


def test_the_defaults_are_the_product_flow():
    assert ScreenshotSpec() == ScreenshotSpec(frame_interval_seconds=30, similarity_threshold=5)
    assert DEFAULT_FRAME_INTERVAL_SECONDS == 30


def test_frames_that_cannot_be_listed_are_an_error(data_tmp_path, agent, failing_storage):
    """An unlistable store must not finish a recording as one without frames."""
    frames = data_tmp_path / "frames"
    frames.mkdir(parents=True)
    _noise_jpeg(frames / "frame_00_00.jpg", 1)
    assert UniversalFileHandler.upload_file(str(frames / "frame_00_00.jpg"))
    (frames / "frame_00_00.jpg").unlink()

    inputs = RecordingInputs(str(frames.parent / "lecture.mp4"), ScreenshotSpec())
    options = image_options(clerk_user_id="owner", task_id="t1", model="m", provider="builtin")
    with failing_storage("ListObjectsV2", "frames/"), pytest.raises(StorageReadError):
        run_screenshots(inputs, options, given={"select": Selection(str(frames), frame_splitter, names=None)})

    assert agent.described == []


def test_reextracting_keeps_versions_and_a_changed_interval_marks_selected_stale(data_tmp_path, monkeypatch):
    _fake_ffmpeg(monkeypatch)
    task = data_tmp_path / "task"
    video = _video(task / "lecture.mp4")
    frames = task / "frames"

    paths, reused = extract_screenshots(video, str(frames), ScreenshotSpec())
    assert len(paths) == 2 and reused is False
    all_head, all_payload = read_json_artifact(str(task), "recording.frames", "all")
    assert all_payload == {"frames": ["frame_00_00.jpg", "frame_00_30.jpg"]}
    assert all_head.version == 1

    selected_head, selected_names, _warnings = dedup_frames(str(frames), 5, "t1")
    assert selected_head is not None and selected_head.version == 1
    assert selected_names == ["frame_00_00.jpg", "frame_00_30.jpg"]

    paths, reused = extract_screenshots(video, str(frames), ScreenshotSpec())
    assert len(paths) == 2 and reused is True
    all_head, _ = read_json_artifact(str(task), "recording.frames", "all")
    selected_head, _ = read_json_artifact(str(task), "recording.frames", "selected")
    assert all_head.version == selected_head.version == 1

    extract_screenshots(video, str(frames), ScreenshotSpec(frame_interval_seconds=45))
    all_head, all_payload = read_json_artifact(str(task), "recording.frames", "all")
    assert all_head.version == 2
    assert all_payload == {"frames": ["frame_00_00.jpg", "frame_00_45.jpg"]}
    selected_head, _ = read_json_artifact(str(task), "recording.frames", "selected")
    assert selected_head.version == 1
    assert ("recording.frames", "selected") in stale_artifacts(str(task), "recording.frames")


def test_running_dedup_twice_reuses_the_selected_head(data_tmp_path):
    task = data_tmp_path / "task"
    frames = task / "frames"
    frames.mkdir(parents=True)
    for name, seed in [("frame_00_00.jpg", 1), ("frame_00_30.jpg", 1), ("frame_01_00.jpg", 2)]:
        _noise_jpeg(frames / name, seed)
    record_frame_lists(str(task), all_frames=("frame_00_00.jpg", "frame_00_30.jpg", "frame_01_00.jpg"))

    first, first_names, first_warnings = dedup_frames(str(frames), 5, "t1")
    second, second_names, second_warnings = dedup_frames(str(frames), 5, "t1")

    assert first is not None and first.version == 1
    assert second is not None and second.id == first.id and second.version == 1
    assert first_names == second_names == ["frame_00_00.jpg", "frame_01_00.jpg"]
    assert first_warnings == second_warnings == []
    store = get_artifact_store()
    workspace = workspace_for_task_folder(str(task))
    assert store.head(workspace, "recording.frames", "all").version == 1


def test_a_failed_dedup_changes_no_paid_description_count_on_retry(frame_dir, agent, monkeypatch):
    for name, seed in [("frame_00_00.jpg", 1), ("frame_00_30.jpg", 1), ("frame_01_00.jpg", 2)]:
        _noise_jpeg(frame_dir / name, seed)
    from app.document_parsing import sidenote_handler

    real_filter = sidenote_handler.filter_similar_images

    def fail_once(*args, **kwargs):
        raise RuntimeError("dedup unavailable")

    monkeypatch.setattr(sidenote_handler, "filter_similar_images", fail_once)
    with pytest.raises(RuntimeError, match="dedup unavailable"):
        _describe(frame_dir)
    assert agent.described == []

    monkeypatch.setattr(sidenote_handler, "filter_similar_images", real_filter)
    result = _describe(frame_dir)
    assert agent.described == ["frame_00_00.jpg", "frame_01_00.jpg"]
    assert result.total_tokens == 2 * 42
