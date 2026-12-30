"""Check recording references, frames, descriptions and transcript timing against workspace facts."""

import io
import json
import os
import struct
from collections import Counter

from PIL import Image

from app.document_parsing.slides_validators import _check_description, _error, validate_source
from app.document_parsing.source_facts import frame_files, recording_duration
from app.kernel.validation import Candidate, ValidationContext, ValidationIssue, ValidationReport, report_of, validator
from app.media_processing.frame_names import FRAME_IMAGE_PATTERN, frame_seconds
from app.note_generation.chaptered.render_check import RECORDING_GRACE_SEC
from app.note_generation.chaptered.transcript import RawSegment, raw_segments

_MAX_EXAMPLES_PER_CODE = 3

validator("recording.audio")(validate_source)


def _unavailable(message: str) -> ValidationIssue:
    return ValidationIssue(code="source_unavailable", severity="warning", message=message)


def _time_limit(ctx: ValidationContext, issues: list[ValidationIssue]) -> float | None:
    duration = recording_duration(ctx)
    if duration is None:
        issues.append(_unavailable("Recording duration is unavailable."))
        return None
    return duration + RECORDING_GRACE_SEC


def _check_frame(name: str, location: str, limit: float | None, issues: list[ValidationIssue]) -> int | None:
    if not FRAME_IMAGE_PATTERN.fullmatch(name):
        issues.append(_error("invalid_frame_name", location, "Invalid frame name.", "Use frame_01_23.jpg."))
        return None
    seconds = frame_seconds(name)
    if limit is not None and seconds is not None and seconds > limit:
        issues.append(
            _error(
                "frame_after_end",
                location,
                f"Frame at {seconds}s exceeds the recording.",
                f"Use a frame at or before {limit:g}s.",
            )
        )
    return seconds


def _all_frames(ctx: ValidationContext) -> set[str] | None:
    head = ctx.store.head(ctx.workspace, "recording.frames", "all")
    try:
        payload = ctx.store.read_json(head, migrate=False) if head else None
    except ValueError:
        return None
    return set(payload["frames"]) if payload is not None else None


@validator("recording.frames")
def validate_frames(candidate: Candidate) -> ValidationReport:
    ctx = candidate.context
    issues: list[ValidationIssue] = []
    limit = _time_limit(ctx, issues)
    files = frame_files(ctx)
    known = None
    if candidate.key == "selected":
        known = ctx.memo("all_frames", lambda: _all_frames(ctx))
        if known is None:
            issues.append(_unavailable("The current all-frames list is unavailable."))

    previous = None
    frames = candidate.content["frames"]
    for index, name in enumerate(frames):
        location = f"frames/{index}"
        seconds = _check_frame(name, location, limit, issues)
        if seconds is None:
            continue
        if previous is not None and seconds <= previous:
            issues.append(
                _error("unordered_frames", location, "Frame times must increase.", f"Use a frame after {previous}s.")
            )
        previous = seconds
        if name not in files:
            issues.append(_error("missing_frame", location, f"Missing {name}.", f"Supply frames/{name}."))
        if known is not None and name not in known:
            issues.append(_error("unknown_frame", location, f"Unknown frame {name}.", "Select a frame from all."))
    return report_of(issues, {"frames": len(frames)})


@validator("recording.frame")
def validate_frame(candidate: Candidate) -> ValidationReport:
    issues: list[ValidationIssue] = []
    location = f"frames/{candidate.key}"
    limit = _time_limit(candidate.context, issues)
    _check_frame(candidate.key, location, limit, issues)
    try:
        with Image.open(io.BytesIO(candidate.content)) as image:  # local-ok: in-memory bytes
            # JPEG integrity is checked during decoding.
            if image.format == "JPEG":
                image.load()
            else:
                image.verify()
    except (OSError, ValueError, SyntaxError, TypeError, struct.error, Image.DecompressionBombError):
        issues.append(
            _error("invalid_image", location, "Image verification failed.", "Provide a complete frame image.")
        )
    return report_of(issues)


@validator("recording.page_analysis")
def validate_page_analysis(candidate: Candidate) -> ValidationReport:
    issues: list[ValidationIssue] = []
    ctx = candidate.context
    limit = _time_limit(ctx, issues)
    stems = {os.path.splitext(name)[0] for name in frame_files(ctx)}
    described = 0
    for key, value in candidate.content.items():
        location = f"pages/{key}"
        if key not in stems:
            issues.append(_error("missing_frame", location, "Frame file is missing.", f"Supply frames/{key}.jpg."))
        _check_frame(f"{key}.jpg", location, limit, issues)
        if _check_description(value, location, issues):
            described += 1
    if not described:
        issues.append(
            _error("empty_artifact", "pages", "Frame descriptions are empty.", "Describe at least one frame.")
        )
    return report_of(issues, {"pages": len(candidate.content), "described_pages": described})


def _invalid_timestamps(content: str, segments: list[RawSegment]) -> list[int]:
    # The chapter parser returns None for both missing fields and unreadable numbers.
    content = content.lstrip("\ufeff").strip()
    if not content.startswith(("{", "[")) or all(
        start is not None and start >= 0 and end is not None for start, end, _ in segments
    ):
        return []
    try:
        data = json.loads(content)
    except json.JSONDecodeError:
        return []
    entries = data.get("segments") if isinstance(data, dict) else data
    if not isinstance(entries, list):
        return []
    originals = ((i, entry) for i, entry in enumerate(entries) if isinstance(entry, dict))
    return [
        i
        for (i, entry), (start, end, _) in zip(originals, segments, strict=True)
        if (start is None and entry.get("start") is not None)
        or (end is None and entry.get("end") is not None)
        or (start is not None and start < 0)
    ]


@validator("recording.transcript")
def validate_transcript(candidate: Candidate) -> ValidationReport:
    content = candidate.content["content"]
    segments = raw_segments(content)
    invalid = _invalid_timestamps(content, segments)
    issues: list[ValidationIssue] = []
    if not any(text.strip() for _, _, text in segments):
        issues.append(_error("empty_artifact", "content", "Transcript is empty.", "Include spoken text."))
    timed = any(start is not None or end is not None for start, end, _ in segments)
    if not timed and not invalid and not issues:
        issues.append(
            ValidationIssue(code="untimed_transcript", severity="warning", message="Transcript has plain text only.")
        )
    if issues and not invalid:
        return report_of(issues, {"segments": len(segments)})

    limit = _time_limit(candidate.context, issues) if timed else None
    counts = Counter(issue.code for issue in issues)

    def record(issue: ValidationIssue) -> None:
        counts[issue.code] += 1
        if counts[issue.code] <= _MAX_EXAMPLES_PER_CODE:
            issues.append(issue)

    for index in invalid:
        record(
            _error(
                "invalid_timestamp",
                f"segments/{index}",
                "Use finite numbers and a non-negative start.",
                'Use {"start": 0, "end": 4, "text": "Hello"}.',
            )
        )

    previous = None
    for index, (start, end, _) in enumerate(segments):
        location = f"segments/{index}"
        if start is not None and previous is not None and start < previous - 1:
            record(
                _error(
                    "unordered_timestamps",
                    location,
                    f"Start {start:g}s precedes {previous:g}s.",
                    "Order cues by start time.",
                )
            )
        previous = start
        if start is not None and end is not None and end < start:
            record(
                _error(
                    "negative_span",
                    location,
                    f"End {end:g}s precedes start {start:g}s.",
                    f"End at or after {start:g}s.",
                )
            )
        if limit is not None and start is not None and start > limit:
            record(
                _error(
                    "timestamp_after_end",
                    location,
                    f"Start {start:g}s exceeds the recording.",
                    f"Start at or before {limit:g}s.",
                )
            )
        elif limit is not None and end is not None and end > limit:
            record(
                ValidationIssue(
                    code="segment_end_after_recording",
                    severity="warning",
                    location=location,
                    message=f"End {end:g}s exceeds the recording.",
                )
            )

    report = report_of(issues, {"segments": len(segments), **counts})
    report.issue_count = counts.total()
    return report
