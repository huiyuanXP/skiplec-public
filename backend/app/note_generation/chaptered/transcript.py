"""Load a task's transcript as ``TranscriptSegment`` list, whatever its format.

``transcription.*`` may hold WebVTT, SRT, Whisper JSON (``segments[].start/end/text``)
or plain text; the format is detected from the content, not the extension.
Whisper repetition hallucinations are collapsed: a phrase looping inside one
segment of at most 1000 chars, and consecutive duplicate or near-duplicate segments at most 30 s apart.
"""

import io
import json
import math
import os
import re
from difflib import SequenceMatcher
from typing import Any

import webvtt
from webvtt.errors import MalformedFileError

from app.note_generation.chaptered.models import TranscriptSegment
from app.shared.logger import get_logger
from app.shared.path_helper import UniversalFileHandler

logger = get_logger(__name__)

RawSegment = tuple[float | None, float | None, str]

_EXTENSION_PREFERENCE = (".vtt", ".srt", ".json", ".txt")
_LOOPING_PHRASE = re.compile(r"(.{4,}?)(?:\s*\1){3,}", re.DOTALL)  # a phrase repeated >= 4 times in a row
_LOOPING_MAX_CHARS = 1000  # Whisper-sized segments; the regex is quadratic in segment length
_CAPTION_MIN_COVERAGE = 0.9  # parsed cue text / non-timing text; below this the content is read as plain text
_NEAR_DUPLICATE_RATIO = 0.9
_REPEAT_MAX_GAP_SECONDS = 30  # repeats further apart in time are real speech


def transcript_file(task_folder: str) -> str | None:
    """The ``{task_folder}/transcription.*`` file the loader reads (best format first), else ``None``."""
    files = UniversalFileHandler.list_files(task_folder, "transcription.*", strict=True)
    return sorted(files, key=_extension_rank)[0] if files else None


def load_transcript_segments(task_folder: str) -> list[TranscriptSegment]:
    """Read ``{task_folder}/transcription.*``; an empty list when the task has none."""
    path = transcript_file(task_folder)
    if not path:
        return []
    if not UniversalFileHandler.ensure_file(path, strict=True):
        logger.error("Transcript not available: %s", path)
        return []
    with open(path, encoding="utf-8") as f:  # local-ok: file guaranteed by ensure_file above
        content = f.read()
    segments = parse_transcript(content)
    logger.info("Loaded transcript %s: %d chars -> %d segments", path, len(content), len(segments))
    return segments


def parse_transcript(content: str) -> list[TranscriptSegment]:
    """Parse transcript text of any supported format into cleaned segments."""
    return _merge_repeats(raw_segments(content, for_generation=True))


def raw_segments(content: str, *, for_generation: bool = False) -> list[RawSegment]:
    """Keep input order and original time spans for transcript validation."""
    content = content.lstrip("﻿").strip()
    if not content:
        return []
    raw = _parse_json(content, strict=for_generation)
    if raw is None and ("-->" in content or (not for_generation and content.startswith("WEBVTT"))):
        raw = _parse_captions(content)
        if (
            raw is not None
            and (for_generation or not raw)
            and _cue_text_chars(raw) < _CAPTION_MIN_COVERAGE * len(_caption_free_text(content))
        ):
            # Text after a blank line inside one cue (Voxtral chunk joins) is dropped by cue parsers.
            raw = [(None, None, line) for line in _caption_free_text(content).splitlines()]
    if raw is None:
        raw = [(None, None, line) for line in content.splitlines()]
    return raw


def format_transcript(segments: list[TranscriptSegment]) -> str:
    """Prompt text: ``mm:ss - text`` lines (``h:mm:ss`` past one hour); untimed text as plain lines."""
    if not any(s.end > 0 for s in segments):
        return "\n".join(s.text for s in segments)
    return "\n".join(f"{_clock(s.start)} - {s.text}" for s in segments)


def _extension_rank(path: str) -> int:
    ext = os.path.splitext(path)[1].lower()
    return _EXTENSION_PREFERENCE.index(ext) if ext in _EXTENSION_PREFERENCE else len(_EXTENSION_PREFERENCE)


def _timestamp(value: Any, *, strict: bool) -> float | None:
    if strict:
        return float(value or 0)
    if not isinstance(value, (str, int, float)) or isinstance(value, bool):
        return None
    try:
        seconds = float(value)
    except (ValueError, OverflowError):
        return None
    return seconds if math.isfinite(seconds) else None


def _parse_json(content: str, *, strict: bool) -> list[RawSegment] | None:
    if content[0] not in "{[":
        return None
    try:
        data = json.loads(content)
    except json.JSONDecodeError:
        return None
    if isinstance(data, dict):
        if not isinstance(data.get("segments"), list):
            return [(None, None, line) for line in str(data.get("text") or "").splitlines()]
        data = data["segments"]
    if not isinstance(data, list):
        return None
    return [
        (
            _timestamp(seg.get("start"), strict=strict),
            _timestamp(seg.get("end"), strict=strict),
            str(seg.get("text") or ""),
        )
        for seg in data
        if isinstance(seg, dict)
    ]


def _parse_captions(content: str) -> list[RawSegment] | None:
    attempts = (
        [("vtt", content)] if content.startswith("WEBVTT") else [("srt", content), ("vtt", f"WEBVTT\n\n{content}")]
    )
    for fmt, text in attempts:
        try:
            captions = webvtt.from_buffer(io.StringIO(text), format=fmt)
        except MalformedFileError:
            continue
        return [(_seconds(c.start), _seconds(c.end), c.text) for c in captions]
    return None


def _caption_free_text(content: str) -> str:
    """Content without the WEBVTT header, cue numbers and timing lines."""
    lines = []
    for line in content.splitlines():
        stripped = line.strip()
        if stripped and "-->" not in stripped and not stripped.startswith("WEBVTT") and not stripped.isdigit():
            lines.append(stripped)
    return "\n".join(lines)


def _cue_text_chars(raw: list[RawSegment]) -> int:
    return sum(len(" ".join(text.split())) for _start, _end, text in raw)


def _merge_repeats(raw: list[RawSegment]) -> list[TranscriptSegment]:
    merged: list[TranscriptSegment] = []
    last_key = ""
    for raw_start, raw_end, text in raw:
        start, end = raw_start or 0.0, raw_end or 0.0
        text = " ".join(text.split())
        if len(text) <= _LOOPING_MAX_CHARS:
            text = _LOOPING_PHRASE.sub(r"\1", text).strip()
        key = re.sub(r"[\W_]+", "", text.lower())
        if not key:
            continue
        adjacent = bool(merged) and start - merged[-1].end <= _REPEAT_MAX_GAP_SECONDS
        if adjacent and (key == last_key or SequenceMatcher(None, key, last_key).ratio() >= _NEAR_DUPLICATE_RATIO):
            merged[-1].end = max(merged[-1].end, end)
            continue
        merged.append(TranscriptSegment(start=max(start, 0.0), end=max(end, start, 0.0), text=text))
        last_key = key
    if len(merged) < len(raw):
        logger.info("Transcript cleanup: %d raw segments -> %d", len(raw), len(merged))
    return merged


def _seconds(timestamp: str) -> float:
    """``HH:MM:SS.mmm`` -> seconds."""
    hours, minutes, secs = timestamp.split(":")
    return int(hours) * 3600 + int(minutes) * 60 + float(secs)


def _clock(seconds: float) -> str:
    total = int(seconds)
    hours, rest = divmod(total, 3600)
    minutes, secs = divmod(rest, 60)
    return f"{hours}:{minutes:02d}:{secs:02d}" if hours else f"{minutes:02d}:{secs:02d}"
