"""Normalize provider token usage and the cost of one reply."""

from __future__ import annotations

import math
from typing import Any


def sanitize_token_count(value: Any) -> int:
    """Return a non-negative integer token count; non-finite or invalid values count as zero."""
    if value is None or isinstance(value, bool):
        return 0
    try:
        number = float(value)
    except (TypeError, ValueError):
        return 0
    if not math.isfinite(number) or number <= 0:
        return 0
    return int(number)


def sanitize_token_cost(value: Any) -> float | None:
    """Return a non-negative finite fee, or None when the value cannot be stored."""
    if value is None or isinstance(value, bool):
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(number) or number < 0:
        return None
    return number
