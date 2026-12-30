"""Public failure details for recordings that completed with a transcript only."""

import re
import subprocess
from typing import Literal

from pydantic import BaseModel

_INCOMPLETE = re.compile(r"Incomplete recording: (\d+(?:\.\d+)?)s readable, expected (\d+(?:\.\d+)?)s")
_SYSTEM_ERROR = re.compile(
    r"No space left on device|Disk quota exceeded|Cannot allocate memory|received signal", re.IGNORECASE
)


class ScreenshotFailure(BaseModel):
    reason: Literal["incomplete", "unreadable", "failed"]
    readable_seconds: float | None = None
    expected_seconds: float | None = None


def classify_screenshot_failure(error: BaseException) -> ScreenshotFailure:
    if match := _INCOMPLETE.search(str(error)):
        return ScreenshotFailure(
            reason="incomplete", readable_seconds=float(match[1]), expected_seconds=float(match[2])
        )

    cause = error.__cause__
    if isinstance(cause, subprocess.CalledProcessError) and cause.returncode > 0:
        stderr = cause.stderr or ""
        if isinstance(stderr, bytes):
            stderr = stderr.decode(errors="replace")
        if not _SYSTEM_ERROR.search(stderr):
            return ScreenshotFailure(reason="unreadable")
    return ScreenshotFailure(reason="failed")
