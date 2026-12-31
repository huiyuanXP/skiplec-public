"""Citation helpers for chat responses."""

from __future__ import annotations

import html
import re

from app.shared.source_markers import strip_marker_closers

_SLIDES_MARKER_PATTERN = re.compile(r"\*slides-\[([a-fA-F0-9]{8}_\d+)\]")
_REF_MARKER_PATTERN = re.compile(r"\*ref-\[([a-fA-F0-9]+):page_(\d+)\]")


def build_citation_span(hash_id: str, page: int, label: str | None = None) -> str:
    """Build the span format already used by the note renderer."""
    safe_page = max(1, int(page))
    safe_label = html.escape(label or f"p.{safe_page}", quote=True)
    safe_hash = html.escape(hash_id, quote=True)
    return f'<span data-citation="" data-hash="{safe_hash}" data-page="{safe_page}" data-label="{safe_label}"></span>'


def apply_citation_markers(content: str) -> str:
    """Convert model-produced slide refs into frontend citation spans."""
    if not content:
        return content
    content = strip_marker_closers(content)

    def replace_slides_hash(match: re.Match[str]) -> str:
        key = match.group(1).lower()
        hash_id, page_str = key.rsplit("_", 1)
        page_num = int(page_str)
        return build_citation_span(hash_id, page_num)

    converted = _SLIDES_MARKER_PATTERN.sub(replace_slides_hash, content)

    def replace_refs(match: re.Match[str]) -> str:
        hash_id = match.group(1)
        page_num = int(match.group(2))
        return build_citation_span(hash_id, page_num)

    return _REF_MARKER_PATTERN.sub(replace_refs, converted)
