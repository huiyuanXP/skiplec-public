"""Check slide coverage, page references, rendered images and the original source files."""

import io
import json
import re
import struct
from collections.abc import Iterator
from typing import Any

from PIL import Image

from app.document_parsing.source_facts import (
    deck_aliases,
    deck_counts,
    deck_pages,
    pdf_info,
    reference_path,
    total_deck_pages,
)
from app.document_parsing.source_files import decode_subtitle
from app.kernel.validation import Candidate, ValidationIssue, ValidationReport, report_of, validator
from app.note_generation.chaptered.transcript import parse_transcript
from app.shared.path_helper import UniversalFileHandler

_PAGE_KEY = re.compile(r"(page|[0-9a-f]{8})_([0-9]{3,})")


def _error(code: str, location: str, message: str, example: str) -> ValidationIssue:
    return ValidationIssue(code=code, severity="error", location=location, message=message, example=example)


def _unavailable() -> ValidationIssue:
    return ValidationIssue(
        code="source_unavailable",
        severity="warning",
        message="Some PDF page counts are unavailable. Only known page bounds were checked.",
    )


def _page_range(key: str, prefix: str, number: int, limit: int | None) -> ValidationIssue | None:
    if number > 0 and (limit is None or number <= limit):
        return None
    example = f"Use a page key between {prefix}_001 and {prefix}_{limit:03d}" if limit else f"Start at {prefix}_001"
    return _error("page_out_of_range", f"pages/{key}", "Page number is outside the source range.", example)


def _check_description(value: Any, location: str, issues: list[ValidationIssue]) -> bool:
    if isinstance(value, dict):
        value = value.get("detailed_markdown", "")
    if not isinstance(value, str):
        issues.append(
            _error("invalid_description", location, "Expected text.", 'Use {"detailed_markdown": "Title"}.')
        )
    elif value.strip():
        return True
    else:
        issues.append(
            ValidationIssue(code="empty_page", severity="warning", location=location, message="Description is empty.")
        )
    return False


@validator("slides.page_text", "slides.page_analysis")
def validate_page_map(candidate: Candidate) -> ValidationReport:
    ctx = candidate.context
    content = candidate.content
    analysis = candidate.kind == "slides.page_analysis"
    if not isinstance(content, dict):
        return report_of([_error("empty_artifact", "pages", "Expected a page map.", 'Use {"page_001": "Title"}')])

    decks = deck_pages(ctx)
    aliases = deck_aliases(ctx)
    total = total_deck_pages(ctx)
    issues = [] if total is not None else [_unavailable()]
    seen: set[tuple[str, int]] = set()
    described = 0
    for key, value in content.items():
        match = _PAGE_KEY.fullmatch(key) if isinstance(key, str) else None
        if not match:
            issues.append(
                _error("page_out_of_range", f"pages/{key}", "Invalid page key.", "Use page_001 or ab12cd34_001")
            )
            continue
        prefix, digits = match.groups()
        deck, number = aliases.get(prefix, prefix), int(digits)
        limit = total if deck == "page" else decks.get(deck)
        if deck != "page" and decks and deck not in deck_counts(ctx):
            issues.append(_error("unknown_deck", f"pages/{key}", "Unknown PDF hash.", f"Use {next(iter(decks))}_001"))
        elif error := _page_range(key, prefix, number, limit):
            issues.append(error)
        elif not analysis and not isinstance(value, str):
            issues.append(_error("missing_page", f"pages/{key}", "Expected page text.", 'Use "" for a scanned page.'))
        elif deck == "page" or deck in decks:
            seen.add((deck, number))
        if analysis and _check_description(value, f"pages/{key}", issues):
            described += 1

    if analysis:
        if not described:
            issues.append(
                _error("empty_artifact", "pages", "All page descriptions are empty.", "Describe at least one page.")
            )
        return report_of(issues, {"pages": total if total is not None else len(content), "described_pages": described})

    expected = sum(decks.values())
    if len(seen) < expected and not any(issue.severity == "error" for issue in issues):
        issues.append(
            _error(
                "missing_page",
                "pages",
                f"Found text for {len(seen)} of {expected} known pages.",
                'Include a key for each page. Use "" for scanned pages.',
            )
        )
    return report_of(issues, {"pages": len(content)})


@validator("slides.pages")
def validate_page_image(candidate: Candidate) -> ValidationReport:
    key = candidate.key
    location = f"pages/{key}"
    total = total_deck_pages(candidate.context)
    issues = [] if total is not None else [_unavailable()]
    match = re.fullmatch(r"page_([0-9]{3,})", key)
    if not match:
        issues.append(_error("page_out_of_range", location, "Expected a global page key.", "Use page_001"))
    elif error := _page_range(key, "page", int(match[1]), total):
        issues.append(error)
    try:
        with Image.open(io.BytesIO(candidate.content)) as image:  # local-ok: in-memory bytes
            image.verify()
    except (OSError, ValueError, SyntaxError, TypeError, struct.error, Image.DecompressionBombError):
        issues.append(
            _error("invalid_image", location, "Image verification failed.", "Provide a complete PNG page image.")
        )
    return report_of(issues)


def _check_text_source(kind: str, data: bytes, location: str) -> Iterator[ValidationIssue]:
    if kind == "source.paper_json":
        try:
            if isinstance(json.loads(data), dict):
                return
        except (ValueError, RecursionError):
            pass
        yield _error("invalid_json", location, "Expected a JSON object.", 'Use an object such as {"pages": []}.')
    else:
        try:
            if parse_transcript(decode_subtitle(data)):
                return
        except (ValueError, TypeError, OverflowError, RecursionError):
            pass
        yield _error(
            "unreadable_subtitle", location, "Subtitle text could not be read.", "Supply UTF-8 captions with text."
        )


def _source_issues(candidate: Candidate) -> Iterator[ValidationIssue]:
    ref = candidate.content_ref
    relative = ref.get("path") or ""
    path = reference_path(candidate.context, relative)
    if not path:
        yield _error(
            "missing_file", "content_ref/path", "Expected a workspace path.", "Use a path such as lecture.pdf."
        )
        return
    location = relative
    kind = candidate.kind
    pdf = kind in ("source.slides", "source.paper") and relative.lower().endswith(".pdf")
    data = None
    pages = None
    if pdf:
        size, pages = pdf_info(candidate.context, relative)
    elif kind in ("source.paper_json", "source.subtitle"):
        data = UniversalFileHandler.read_bytes(path, strict=True)
        size = len(data) if data is not None else None
    else:
        # Large recording uploads only need a metadata lookup.
        info = UniversalFileHandler.get_file_info(path, strict=True)
        size = info["size"] if info else UniversalFileHandler.getsize(path)

    if size is None:
        yield _error("missing_file", location, "Source file is missing.", "Upload the original file to this workspace.")
        return
    expected = ref.get("size")
    if expected is not None and expected != size:
        yield _error(
            "size_mismatch", location, f"Found {size} bytes.", f"Supply the registered file of {expected} bytes."
        )
    if not size:
        yield _error("empty_file", location, "Source file is empty.", "Upload a file with content.")
    elif pdf and not pages:
        yield _error("unreadable_pdf", location, "PDF could not be read.", "Upload a PDF with at least one page.")
    elif data is not None:
        yield from _check_text_source(kind, data, location)


@validator("source.slides", "source.recording", "source.subtitle", "source.paper", "source.paper_json")
def validate_source(candidate: Candidate) -> ValidationReport:
    return report_of(_source_issues(candidate))
