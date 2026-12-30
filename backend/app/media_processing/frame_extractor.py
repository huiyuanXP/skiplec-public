"""Stage one JPEG every N seconds with one ffmpeg packet scan and one decode."""

import glob
import math
import os
import shutil
import subprocess
import tempfile
from collections.abc import Iterator
from contextlib import contextmanager
from fractions import Fraction

from app.media_processing.frame_names import frame_stem
from app.shared.logger import get_logger
from app.shared.structured_logging import media_diagnostic_tail
from app.shared.task_folders import MEDIA_STAGING_PREFIX

logger = get_logger(__name__)

_FRAME_ERROR = "The recording cannot be read. Choose a file that plays normally and upload it again."


@contextmanager
def staged_frames(video_path: str, frame_dir: str, interval_seconds: int) -> Iterator[list[str]]:
    """Extract frames into a hidden sibling directory on the same filesystem as ``frame_dir``.

    The caller publishes the returned frames after ffmpeg has finished, so an
    unreadable video leaves ``frame_dir`` unchanged. The hidden directory name
    stays out of note scans and keeps ``os.replace`` atomic.
    """
    parent = os.path.dirname(os.path.abspath(frame_dir))
    os.makedirs(parent, exist_ok=True)
    staging_dir = tempfile.mkdtemp(prefix=f"{MEDIA_STAGING_PREFIX}frames-", dir=parent)
    try:
        duration = _recording_duration(video_path)
        count = max(1, math.ceil(round(duration, 3) / interval_seconds))
        output = os.path.join(staging_dir, "tmp_%04d.jpg")
        _run([
            "ffmpeg", "-nostdin", "-v", "error",
            "-i", video_path,
            "-vf", f"tpad=stop=-1:stop_mode=clone,fps=1/{interval_seconds}:start_time=0:round=up",
            "-frames:v", str(count),
            "-q:v", "2",
            "-y", output,
        ], video_path, output)

        frames: list[str] = []
        for index, tmp_path in enumerate(sorted(glob.glob(os.path.join(staging_dir, "tmp_*.jpg")))):
            frame_path = os.path.join(staging_dir, f"frame_{frame_stem(index * interval_seconds)}.jpg")
            os.replace(tmp_path, frame_path)
            frames.append(frame_path)
        yield frames
    finally:
        shutil.rmtree(staging_dir, ignore_errors=True)


def _recording_duration(video_path: str) -> float:
    # MediaRecorder can omit the header duration, and truncated files can overstate it.
    # ffmpeg joins timestamp discontinuities on the same timeline used for decoding.
    # Require a non-cover video track here so ffmpeg can auto-select among real tracks at decode time.
    scan = _run([
        "ffmpeg", "-nostdin", "-v", "error", "-i", video_path,
        "-map", "0:V", "-map", "0:a?", "-c", "copy", "-f", "framecrc", "-",
    ], video_path)
    time_bases: dict[int, Fraction] = {}
    end_ticks: dict[int, int] = {}
    last_flags: dict[int, int] = {}
    for line in scan.stdout.splitlines():
        if line.startswith("#tb "):
            stream_id, base = line[4:].split(":")
            time_bases[int(stream_id)] = Fraction(base.strip())
        elif line and not line.startswith("#"):
            packet = line.split(",")
            stream = int(packet[0])
            extras = (field.strip() for field in packet[6:])
            flags = next((int(field[2:], 16) for field in extras if field.startswith("F=")), 0x1)
            last_flags[stream] = flags
            if flags & 0x4:  # Edit lists can leave packets beyond the visible end.
                continue
            end = int(packet[2]) + int(packet[3])
            end_ticks[stream] = max(end_ticks.get(stream, end), end)

    readable = float(max((ticks * time_bases[stream] for stream, ticks in end_ticks.items()), default=0))
    # A cut damages the last packet of one track; intact packets of another track can still follow it.
    if any(flags & 0x2 for flags in last_flags.values()):
        probe = _run([
            "ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", video_path,
        ], video_path)
        duration = probe.stdout.strip()
        expected = float(duration) if duration != "N/A" else None
        # A recorder that crashed loses its last fragment; the rest of a long recording stays usable.
        if expected is not None and expected - readable > max(0.1, expected * 0.01):
            logger.error(
                "Recording is shorter than its declared duration",
                extra={
                    "event_domain": "media_processing",
                    "event_action": "extract_frames",
                    "event_outcome": "failure",
                    "fields": {
                        "readable_seconds": readable,
                        "expected_seconds": expected,
                        "returncode": scan.returncode,
                        "probe_returncode": probe.returncode,
                        "stderr": media_diagnostic_tail(scan.stderr, video_path),
                        "probe_output": expected,
                        "probe_stderr": media_diagnostic_tail(probe.stderr, video_path),
                    },
                },
            )
            raise RuntimeError(
                f"Incomplete recording: {readable:.3f}s readable, expected {expected:.3f}s. "
                "Re-export the recording or upload the complete file."
            )
    return readable


def _run(command: list[str], *paths: str) -> subprocess.CompletedProcess[str]:
    try:
        return subprocess.run(command, check=True, capture_output=True, text=True)
    except subprocess.CalledProcessError as exc:
        logger.error(
            "FFmpeg frame extraction command failed",
            extra={
                "event_domain": "media_processing",
                "event_action": "extract_frames",
                "event_outcome": "failure",
                "fields": {
                    "command": command[0],
                    "returncode": exc.returncode,
                    "stderr": media_diagnostic_tail(exc.stderr, *paths),
                },
            },
        )
        raise RuntimeError(_FRAME_ERROR) from exc
    except OSError as exc:
        logger.error(
            "Could not start FFmpeg for frame extraction",
            extra={
                "event_domain": "media_processing",
                "event_action": "extract_frames",
                "event_outcome": "failure",
                "fields": {"command": command[0], "error": str(exc)},
            },
        )
        raise RuntimeError(_FRAME_ERROR) from exc
