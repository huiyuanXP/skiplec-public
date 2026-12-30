"""Match note chapters and the extra section to time ranges in the recording."""

import re

import poml
from pydantic import BaseModel

from app.note_generation.chaptered.models import TranscriptSegment
from app.note_generation.enrichment.sections import NoteChapter
from app.note_generation.poml_templates import get_poml_prompt_path

MAX_RANGES = 4
EXCERPT_CHARS = 300
_TAG = re.compile(r"<[^>]+>")

Span = tuple[float, float]


class TimeSpanDraft(BaseModel):
    start: str  # "mm:ss" or "h:mm:ss"
    end: str


class ChapterAlignmentDraft(BaseModel):
    id: int
    ranges: list[TimeSpanDraft] = []


class AlignmentDraft(BaseModel):
    chapters: list[ChapterAlignmentDraft]
    extra: list[TimeSpanDraft] = []


class Alignment(BaseModel):
    """Seconds from the start of the recording; ``chapters`` is keyed by the 1-based H2 index."""

    chapters: dict[int, list[Span]]
    extra: list[Span] = []
    fallback: bool = False


def mmss(seconds: float) -> str:
    s = int(seconds)
    return f"{s // 60:02d}:{s % 60:02d}"


def parse_time(value: str | float | int) -> float:
    """Seconds from ``"mm:ss"``, ``"h:mm:ss"`` (brackets allowed) or a number; minutes may exceed 59."""
    if isinstance(value, int | float):
        return float(value)
    parts = value.strip().strip("[]").split(":")
    if not 1 <= len(parts) <= 3:
        raise ValueError(f"bad time {value!r}")
    seconds = 0.0
    for part in parts:
        seconds = seconds * 60 + float(part)
    return seconds


def transcript_lines(segments: list[TranscriptSegment]) -> str:
    return "\n".join(f"[{mmss(s.start)}] {s.text}" for s in segments)


def segments_in(segments: list[TranscriptSegment], spans: list[Span]) -> list[TranscriptSegment]:
    """Segments overlapping any span (closed at both ends), in time order."""
    return [s for s in segments if any(s.start <= end and s.end >= start for start, end in spans)]


def _excerpt(text: str) -> str:
    body = "\n".join(text.splitlines()[1:]) if text.startswith("## ") else text
    return " ".join(_TAG.sub("", body).split())[:EXCERPT_CHARS]


def build_align_messages(
    chapters: list[NoteChapter],
    summaries: dict[int, str],
    segments: list[TranscriptSegment],
    *,
    lecture_title: str,
    language: str,
    duration_sec: float,
) -> list[dict]:
    chapter_lines = []
    for c in chapters:
        lines = [f"{c.index}. {c.title or lecture_title}"]
        if summaries.get(c.index):
            lines.append(f"   概述：{summaries[c.index]}")
        lines.append(f"   开头：{_excerpt(c.text)}")
        chapter_lines.append("\n".join(lines))
    context = {
        "lecture_title": lecture_title,
        "language": language,
        "chapter_count": len(chapters),
        "chapters_text": "\n".join(chapter_lines),
        "duration_text": mmss(duration_sec),
        "transcript_text": transcript_lines(segments),
    }
    return poml.poml(get_poml_prompt_path("enrich_align.poml"), context, format="openai_chat")["messages"]


def _spans(drafts: list[TimeSpanDraft], duration: float) -> list[Span]:
    spans: list[Span] = []
    for draft in drafts:
        try:
            start, end = parse_time(draft.start), parse_time(draft.end)
        except ValueError:
            continue
        start, end = max(0.0, start), min(duration, end)
        if end > start:
            spans.append((start, end))
    return sorted(spans)[:MAX_RANGES]


def repair_alignment(draft: AlignmentDraft, chapter_ids: list[int], duration: float) -> Alignment:
    """Clamp spans to the recording, drop empty or unknown ones; every chapter gets an entry."""
    by_id = {c.id: _spans(c.ranges, duration) for c in draft.chapters if c.id in chapter_ids}
    return Alignment(chapters={i: by_id.get(i, []) for i in chapter_ids}, extra=_spans(draft.extra, duration))


def proportional_alignment(chapters: list[NoteChapter], duration: float) -> Alignment:
    """Split the recording in chapter order, proportional to each chapter's text length."""
    total = sum(len(c.text) for c in chapters) or 1
    spans, start = {}, 0.0
    for c in chapters:
        end = start + duration * len(c.text) / total
        spans[c.index] = [(start, end)]
        start = end
    return Alignment(chapters=spans, fallback=True)
