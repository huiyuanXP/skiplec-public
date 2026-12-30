"""Input fingerprints and completion markers for reusable processing stages."""

import hashlib
import json
import os
from typing import Any

from app.shared.path_helper import (
    StorageReadError,
    StorageWriteError,
    UniversalFileHandler,
)


def input_sha256(**inputs: Any) -> str:
    """Hash a stage's inputs so a stored output is reused only for the same inputs."""
    payload = json.dumps(inputs, ensure_ascii=False, sort_keys=True)
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def file_sha256(path: str) -> str:
    """Content hash of a stage's input file; an unreadable input stops before any paid call."""
    try:
        info = UniversalFileHandler.hash_file(path)
    except StorageReadError:
        raise
    except Exception as exc:
        raise StorageReadError(f"Could not read {os.path.basename(path)}; try again later") from exc
    if info is None:
        raise StorageReadError(f"Could not read {os.path.basename(path)}; try again later")
    return info[0]


def stage_is_current(marker_path: str, input_sha: str) -> bool:
    """Whether the stage's completion marker names exactly this input."""

    def accept(contents: list[str]) -> bool | None:
        try:
            marker = json.loads(contents[0])
        except ValueError:
            return None
        if not isinstance(marker, dict) or marker.get("input_sha256") != input_sha:
            return None
        return True

    return UniversalFileHandler.load_checkpoint((marker_path,), accept) is True


def mark_stage_current(marker_path: str, input_sha: str, **metadata: Any) -> None:
    """Record that the stage's output is complete for this input."""
    UniversalFileHandler.write_checkpoint(
        marker_path, json.dumps({**metadata, "input_sha256": input_sha}, ensure_ascii=False)
    )


def clear_stage_marker(marker_path: str) -> None:
    """Clear the marker before redoing a stage, so an interrupted half-written output is not reused."""
    if not UniversalFileHandler.remove(marker_path, strict=True):
        raise StorageWriteError(f"Could not remove {os.path.basename(marker_path)}; try again later")
