"""staged_frames: one ffmpeg decode, frames named by their time in the recording."""

import io
import json
import struct
import subprocess
from fractions import Fraction
from pathlib import Path

import pytest
from PIL import Image

from app.document_parsing.screenshot_failure import classify_screenshot_failure
from app.media_processing.frame_extractor import staged_frames
from app.shared.logger import console_handler


def _fake_ffmpeg(monkeypatch, *, frames: int = 0, fail_stderr: str | None = None):
    calls: list[list[str]] = []

    def fake_run(command, **kwargs):
        if "framecrc" in command:
            duration = max(1, frames * 30)
            output = f"#tb 0: 1/1\n0, {duration - 1}, {duration - 1}, 1, 10, 0x00000000\n"
            return subprocess.CompletedProcess(command, 0, stdout=output, stderr="")
        calls.append(command)
        pattern = next(arg for arg in command if arg.endswith("tmp_%04d.jpg"))
        if fail_stderr is not None:
            with open(pattern % 1, "wb") as partial:  # ffmpeg leaves partial output behind
                partial.write(b"partial")
            raise subprocess.CalledProcessError(1, command, stderr=f"{pattern}: {pattern % 1}: {fail_stderr}")
        for index in range(int(command[command.index("-frames:v") + 1])):
            with open(pattern % (index + 1), "wb") as frame:
                frame.write(b"jpeg")
        return subprocess.CompletedProcess(command, 0)

    monkeypatch.setattr(subprocess, "run", fake_run)
    return calls


def test_frames_are_named_by_time_and_use_one_decode(tmp_path, monkeypatch):
    calls = _fake_ffmpeg(monkeypatch, frames=3)

    with staged_frames("lecture.mp4", str(tmp_path / "frames"), 30) as staged:
        assert [Path(p).name for p in staged] == ["frame_00_00.jpg", "frame_00_30.jpg", "frame_01_00.jpg"]

    assert len(calls) == 1
    assert "tpad=stop=-1:stop_mode=clone,fps=1/30:start_time=0:round=up" in calls[0]
    assert not any(tmp_path.rglob("*.jpg"))


def test_names_stay_valid_past_100_minutes(tmp_path, monkeypatch):
    _fake_ffmpeg(monkeypatch, frames=202)

    with staged_frames("lecture.mp4", str(tmp_path / "frames"), 30) as staged:
        assert staged[-1].endswith("frame_100_30.jpg")


def test_an_ffmpeg_failure_raises_a_readable_error_logs_raw_output_and_leaves_no_partial_frames(tmp_path, monkeypatch):
    stream = io.StringIO()
    monkeypatch.setattr(console_handler, "stream", stream)
    _fake_ffmpeg(monkeypatch, fail_stderr="moov atom not found")

    with pytest.raises(RuntimeError, match="The recording cannot be read") as error:
        with staged_frames("broken.mp4", str(tmp_path / "Private folder" / "frames"), 30):
            pass

    message = str(error.value)
    assert "moov atom not found" not in message
    assert "broken.mp4" not in message
    assert "Choose a file that plays normally and upload it again." in message
    event = json.loads(stream.getvalue())
    assert event["event.domain"] == "media_processing"
    assert event["returncode"] == 1
    assert event["stderr"] == "[redacted]: [redacted]: moov atom not found"
    assert list(tmp_path.rglob(".skiplec-frames-*")) == []


def _ffmpeg(*args):
    subprocess.run(["ffmpeg", "-nostdin", "-v", "error", *args], check=True)


def _record(path, seconds, fps, *options, codec="libx264"):
    # Expand each frame-number bit to a 16x16 tile so JPEG compression preserves it.
    source = (
        f"color=black:s=4x4:r={fps}:d={seconds},format=gray,"
        "geq=lum='255*mod(floor(N/pow(2,X+4*Y)),2)',scale=64:64:flags=neighbor"
    )
    preset = ["-preset", "ultrafast"] if codec == "libx264" else []
    _ffmpeg(
        "-f", "lavfi", "-i", source, *options,
        "-c:v", codec, *preset, "-pix_fmt", "yuv420p", path,
    )


def _frame_number(path):
    with Image.open(path) as jpeg:
        gray = jpeg.convert("L")
        return sum(
            1 << bit for bit in range(16)
            if gray.getpixel((16 * (bit % 4) + 8, 16 * (bit // 4) + 8)) >= 128
        )


def _extract_numbers(video, count):
    with staged_frames(str(video), str(video.parent / "frames"), 30) as paths:
        assert [Path(p).name for p in paths] == [
            f"frame_{i // 2:02d}_{i % 2 * 30:02d}.jpg" for i in range(count)
        ]
        return [_frame_number(p) for p in paths]


@pytest.mark.parametrize(("seconds", "fps", "count"), [
    (5, "25", 1), (61, "30000/1001", 3),
])
def test_samples_show_the_frame_displayed_at_each_interval(tmp_path, seconds, fps, count):
    video = tmp_path / "lecture.mp4"
    _record(video, seconds, fps)

    rate = Fraction(fps)
    for index, number in enumerate(_extract_numbers(video, count)):
        assert 0 <= index * 30 - number / rate < 1 / rate


def test_edit_list_excludes_the_trimmed_tail(tmp_path):
    video = tmp_path / "trimmed.mp4"
    _record(video, 61, 25, "-g", "250")
    data = bytearray(video.read_bytes())
    # End the edit at 29s between keyframes so the demuxer marks later packets for discard.
    struct.pack_into(">I", data, data.index(b"elst") + 12, 29000)
    video.write_bytes(data)

    assert _extract_numbers(video, 1) == [0]


def test_variable_frame_rate_holds_each_picture_until_the_next(tmp_path):
    video = tmp_path / "slides.mp4"
    # Hold the last slide to 70s so the 60s sample falls inside its duration.
    _record(
        video, 36, 1, "-vf", "select='eq(n,0)+eq(n,5)+eq(n,35)'", "-fps_mode", "vfr",
        "-bf", "0", "-bsf:v", r"setts=duration=if(eq(N\,2)\,35/TB\,DURATION)",
    )

    assert _extract_numbers(video, 3) == [0, 5, 35]


def test_samples_are_relative_to_the_recording_start(tmp_path):
    video = tmp_path / "offset.mp4"
    _record(video, 61, 25, "-output_ts_offset", "7")

    assert _extract_numbers(video, 3) == [0, 30 * 25, 60 * 25]


def test_concatenated_ts_samples_follow_the_decoded_timeline(tmp_path):
    first, second = tmp_path / "first.ts", tmp_path / "second.ts"
    _record(first, 61, 25)
    _record(second, 61, 25, "-output_ts_offset", "5000")
    video = tmp_path / "joined.ts"
    video.write_bytes(first.read_bytes() + second.read_bytes())

    numbers = _extract_numbers(video, 5)
    assert numbers[:3] == [0, 30 * 25, 60 * 25]
    assert abs(numbers[3] - 29 * 25) <= 2


def test_video_starting_after_audio_uses_first_picture_at_zero(tmp_path):
    video = tmp_path / "delayed.mp4"
    _record(
        video, 58, 25, "-f", "lavfi", "-i", "anullsrc=d=61",
        "-vf", "setpts=PTS+3/TB", "-fps_mode", "vfr",
    )

    assert _extract_numbers(video, 3) == [0, 27 * 25, 57 * 25]


def test_unusable_recording_reports_a_readable_error_and_leaves_no_images(tmp_path, monkeypatch):
    stream = io.StringIO()
    monkeypatch.setattr(console_handler, "stream", stream)
    filename, error = "truncated.mp4", "moov atom not found"
    video = tmp_path / f"Private lecture {filename}"
    _record(video, 5, 25)
    video.write_bytes(video.read_bytes()[:2048])

    frames = tmp_path / "frames"
    with pytest.raises(RuntimeError, match="The recording cannot be read") as raised:
        with staged_frames(str(video), str(frames), 30):
            pass
    assert classify_screenshot_failure(raised.value).reason == "unreadable"
    assert error not in str(raised.value)
    line = stream.getvalue()
    event = json.loads(line)
    assert event["event.action"] == "extract_frames"
    assert event["returncode"] != 0
    assert error in event["stderr"]
    assert str(tmp_path) not in line and "Private" not in line and "lecture" not in line and filename not in line
    assert not frames.exists() or list(frames.iterdir()) == []


def test_static_slide_lasts_until_audio_ends(tmp_path):
    video = tmp_path / "live.webm"
    _record(
        video, 36, 1, "-f", "lavfi", "-i", "anullsrc=d=130",
        "-vf", "select='eq(n,0)+eq(n,5)+eq(n,35)'", "-fps_mode", "vfr",
        "-f", "webm", "-live", "1", codec="libvpx",
    )
    probe = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", video],
        check=True, capture_output=True, text=True,
    )
    assert probe.stdout.strip() == "N/A"

    assert _extract_numbers(video, 5) == [0, 5, 35, 35, 35]


def test_audio_with_cover_art_has_no_video(tmp_path):
    cover = tmp_path / "cover.jpg"
    Image.new("RGB", (64, 64)).save(cover)
    video = tmp_path / "audio.mp4"
    _ffmpeg(
        "-f", "lavfi", "-i", "anullsrc=d=1", "-i", cover, "-map", "0:a", "-map", "1:v",
        "-c:v", "copy", "-c:a", "aac", "-disposition:v", "attached_pic", video,
    )

    frames = tmp_path / "frames"
    with pytest.raises(RuntimeError, match="The recording cannot be read"):
        with staged_frames(str(video), str(frames), 30):
            pass
    assert not frames.exists() or list(frames.iterdir()) == []


def test_truncated_faststart_mp4_reports_readable_and_expected_length(tmp_path, monkeypatch):
    seconds, fps, percent = 61, 5, 60
    stream = io.StringIO()
    monkeypatch.setattr(console_handler, "stream", stream)
    video = tmp_path / "Private lecture.mp4"
    # Lossless keyframes keep the entire faststart header inside the first 10%.
    _record(
        video, seconds, fps, "-f", "lavfi", "-i", f"anullsrc=d={seconds}",
        "-g", "1", "-qp", "0", "-movflags", "+faststart",
    )
    data = video.read_bytes()
    video.write_bytes(data[:len(data) * percent // 100])

    frames = tmp_path / "frames"
    with pytest.raises(RuntimeError, match="Incomplete recording") as error:
        with staged_frames(str(video), str(frames), 30):
            pass
    message = str(error.value)
    assert "readable" in message
    assert f"expected {seconds:.3f}" in message
    assert "Re-export the recording or upload the complete file." in message
    assert "partial file" not in message
    line = stream.getvalue()
    event = json.loads(line)
    assert event["returncode"] == event["probe_returncode"] == 0
    assert event["expected_seconds"] == event["probe_output"] == seconds
    assert f"{event['readable_seconds']:.3f}s readable" in message
    failure = classify_screenshot_failure(error.value)
    assert (failure.reason, failure.expected_seconds) == ("incomplete", seconds)
    assert failure.readable_seconds == pytest.approx(event["readable_seconds"], abs=0.001)
    assert str(tmp_path) not in line and "Private" not in line and "lecture.mp4" not in line
    assert str(video) not in message
    assert not frames.exists() or list(frames.iterdir()) == []
