"""Frame file names: ``frame_{MM}_{SS}.jpg`` where MM is 2 or 3 digits (>= 100 minutes)."""

import re

_MINUTES = r"\d{2,3}"
_SECONDS = r"\d{2}"

FRAME_PATTERN = re.compile(rf"frame_({_MINUTES})_({_SECONDS})\.jpg", re.IGNORECASE)
FRAME_IMAGE_PATTERN = re.compile(rf"frame_({_MINUTES})_({_SECONDS})\.(?:jpg|png)", re.IGNORECASE)
FRAME_REF_PATTERN = re.compile(rf"\*frames-\[({_MINUTES}:{_SECONDS})\]")  # note syntax *frames-[mm:ss]


def frame_stem(seconds: float) -> str:
    """Seconds -> ``MM_SS`` (minutes zero-padded to at least 2 digits)."""
    return f"{int(seconds // 60):02d}_{int(seconds % 60):02d}"


def frame_seconds(filename: str) -> int | None:
    """Frame file name -> seconds from the recording start, or None for other names."""
    match = FRAME_IMAGE_PATTERN.search(filename)
    return int(match.group(1)) * 60 + int(match.group(2)) if match else None
