"""Shared handling of `*slides-[...]`, `*frames-[...]` and `*ref-[...]` source markers."""

import re

# A `*` closing a marker is dropped unless it opens the next marker or a `**` bold run.
_MARKER_CLOSER = re.compile(
    r"(\*(?:slides|frames|ref)-\[[^\]]+\])\*(?!(?:slides|frames|ref)-\[)(?=(?:\*\*)*(?:\*(?:slides|frames|ref)-\[|(?!\*)))"
)


def strip_marker_closers(text: str) -> str:
    """Drop the trailing `*` a model sometimes writes after a source marker (`*slides-[a]*`).

    The star before a following marker (`*slides-[a]*slides-[b]`) or a `**` bold run
    (`*slides-[a]**bold**`) stays, so marker replacement never leaves a stray `*` behind
    and never eats markup. Repeating the call changes nothing.
    """
    return _MARKER_CLOSER.sub(r"\1", text)
