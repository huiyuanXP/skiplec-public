"""Build the SourceIndex of a task folder: slides in global reading order, frames by time, transcript."""

import json
import os
import re
from collections.abc import Mapping

from app.kernel.artifact_legacy import ensure_task_artifacts
from app.kernel.artifacts import best_effort_record
from app.note_generation.chaptered.models import SourceIndex, SourceItem, SourceKind, TranscriptSegment
from app.note_generation.chaptered.transcript import load_transcript_segments
from app.notes import source_materials_state
from app.shared.logger import get_logger
from app.shared.path_helper import UniversalFileHandler

logger = get_logger(__name__)

_FRAME_KEY = re.compile(r"^frame_(\d+)_(\d{2})$")
_SLIDE_KEY = re.compile(r"^([0-9a-f]{8})_(\d+)$", re.I)
_RAW_SLIDE_CITATION = re.compile(r"(\*slides-\[)([0-9a-f]{8})_(\d+)(\])", re.I)
_SPAN_TAG = re.compile(r"<span\b[^>]*>", re.I)
_SPAN_DATA_HASH = re.compile(r'(\bdata-hash=")([0-9a-f]{8})(")', re.I)


def _read_pages(path: str) -> dict[str, str]:
    """Page key -> page markdown, in file order (the global order across all PDFs)."""
    raw = UniversalFileHandler.read_current_file(path)
    if not raw:
        return {}
    return page_texts(json.loads(raw))


def page_texts(pages: dict) -> dict[str, str]:
    return {k: (v.get("detailed_markdown", "") if isinstance(v, dict) else str(v)) for k, v in pages.items()}


def _frame_seconds(key: str) -> int | None:
    m = _FRAME_KEY.match(key)
    return int(m.group(1)) * 60 + int(m.group(2)) if m else None


def _title(markdown: str) -> str:
    lines = [ln.strip() for ln in markdown.splitlines() if ln.strip()]
    heading = next((ln for ln in lines if ln.startswith("#")), None)
    return (heading or (lines[0] if lines else "")).lstrip("#").strip()[:80]


def canonical_slide_key(key: str, aliases: Mapping[str, str]) -> str:
    """A slide key's current PDF hash, following ``pdf_hash_aliases`` when its hash was replaced."""
    match = _SLIDE_KEY.match(key)
    if not match:
        return key
    target = aliases.get(match.group(1).lower())
    return f"{target}_{match.group(2)}" if target else key


def normalize_citation_keys(text: str, aliases: Mapping[str, str]) -> str:
    """Emit slide citations under the current PDF hash, for both raw markers and converted citation spans."""
    if not text or not aliases:
        return text

    def normalize_hash(hash_id: str) -> str:
        return aliases.get(hash_id.lower(), hash_id)

    def normalize_raw(match: re.Match) -> str:
        target = aliases.get(match.group(2).lower())
        return f"{match.group(1)}{target}_{match.group(3)}{match.group(4)}" if target else match.group(0)

    def normalize_span(match: re.Match) -> str:
        tag = match.group(0)
        if "data-citation" not in tag:
            return tag
        return _SPAN_DATA_HASH.sub(
            lambda attr: f"{attr.group(1)}{normalize_hash(attr.group(2))}{attr.group(3)}", tag
        )

    return _SPAN_TAG.sub(normalize_span, _RAW_SLIDE_CITATION.sub(normalize_raw, text))


def _expand_slide_aliases(pages: dict[str, str], aliases: dict[str, str]) -> dict[str, str]:
    """Also answer replaced PDF hash keys with the page text stored under the current hash."""
    if not pages or not aliases:
        return pages
    expanded = dict(pages)
    for key, text in pages.items():
        match = _SLIDE_KEY.match(key)
        if not match:
            continue
        current_hash = match.group(1).lower()
        for alias, target in aliases.items():
            if target == current_hash:
                expanded.setdefault(f"{alias}_{match.group(2)}", text)
    return expanded


def load_source_texts_with_aliases(
    task_folder: str, *, aliases: dict[str, str] | None = None
) -> tuple[dict[str, str], dict[str, str]]:
    """Full markdown of every source and the PDF hash aliases used to expand replaced PDF keys."""
    if aliases is None:
        aliases = source_materials_state.pdf_hash_aliases(task_folder)
    slides = _read_pages(os.path.join(task_folder, "slides_img", "all_pages.json"))
    frames = _read_pages(os.path.join(task_folder, "frames", "all_pages.json"))
    return source_texts(slides, frames, aliases), aliases


def source_texts(slides: dict[str, str], frames: dict[str, str], aliases: dict[str, str]) -> dict[str, str]:
    return {**_expand_slide_aliases(slides, aliases), **frames}


def load_source_texts(task_folder: str) -> dict[str, str]:
    """Full markdown of every slide and frame, keyed like ``SourceItem.key``; replaced PDF hashes resolve by alias."""
    return load_source_texts_with_aliases(task_folder)[0]


def build_source_index(task_folder: str) -> SourceIndex:
    best_effort_record(
        "legacy_artifacts",
        lambda: ensure_task_artifacts(task_folder, producer="legacy"),
        task_folder=task_folder,
    )
    slides = _read_pages(os.path.join(task_folder, "slides_img", "all_pages.json"))
    frames = _read_pages(os.path.join(task_folder, "frames", "all_pages.json"))
    return index_sources(task_folder, slides, frames, load_transcript_segments(task_folder))


def index_sources(
    task_folder: str, slides: dict[str, str], frames: dict[str, str], transcript: list[TranscriptSegment]
) -> SourceIndex:
    """Keep slides in reading order and append frames in chronological order."""
    timed_frames = sorted(
        ((t, k) for k in frames if (t := _frame_seconds(k)) is not None),
    )
    entries: list[tuple[str, SourceKind, int | None, str]] = [(k, "slide", None, slides[k]) for k in slides] + [
        (k, "frame", t, frames[k]) for t, k in timed_frames
    ]
    items = [
        SourceItem(key=k, kind=kind, order=i, t_sec=t, title=_title(md), preview=md[:200], chars=len(md))
        for i, (k, kind, t, md) in enumerate(entries)
    ]
    ends = [s.end for s in transcript] + [t for t, _ in timed_frames]
    return SourceIndex(
        task_folder=task_folder,
        items=items,
        transcript=transcript,
        duration_sec=max(ends) if ends else None,
    )
