"""HTTP byte-range parsing shared by video and paper static-file routes."""

from __future__ import annotations

import re

_RANGE_HEADER = re.compile(r"^bytes=(\d{1,18})?-(\d{1,18})?$", re.IGNORECASE)


def parse_byte_range(header: str | None, size: int) -> tuple[int, int] | None:
    """Resolve one HTTP byte-range header against a file of `size` bytes.

    Returns inclusive `(start, end)` for a satisfiable single range, else None.
    """
    if not header or size <= 0:
        return None
    match = _RANGE_HEADER.match(header.strip())
    if not match:
        return None
    start_text, end_text = match.groups()
    if not start_text and not end_text:
        return None
    if not start_text:
        suffix = int(end_text)
        if suffix <= 0:
            return None
        return max(size - suffix, 0), size - 1
    start = int(start_text)
    if start >= size:
        return None
    end = int(end_text) if end_text else size - 1
    if end < start:
        return None
    return start, min(end, size - 1)
