"""Parse CSV / Anki text exports of front, back and optional tags into validated cards.

The importer accepts two columns (`front,back`) or three (`front,back,tags`), and reads Anki
text exports through their metadata headers: the declared separator, legacy metadata lines
(`#notetype:`, `#deck:`, ...), and column declarations (`#notetype column`, `#deck column`,
`#tags column`, `#columns`) are honored so extra Anki columns do not become card fields.
Blank lines are skipped; every other row either becomes a card, a same-file duplicate, or
a row error with its line number (including NUL bytes and over-length fields), so one bad row
never discards the good ones. Malformed CSV text raises `ImportInputError` for the whole file.
"""

from __future__ import annotations

import csv
import io
from collections.abc import Iterator
from dataclasses import dataclass

from app.learning.models import KnowledgeKind
from app.learning.source_match import normalize_key

MAX_IMPORT_BYTES = 16 * 1024 * 1024
MAX_IMPORT_ROWS = 2000
MAX_IMPORT_TERM_CHARS = 256
MAX_IMPORT_DEFINITION_CHARS = 2000
MAX_IMPORT_TAGS_CHARS = 512

_METADATA_KEYS = frozenset(
    {
        "separator",
        "html",
        "tags",
        "columns",
        "notetype",
        "deck",
        "notetype column",
        "deck column",
        "tags column",
        "guid column",
        "match scope",
        "if matches",
    }
)
_SEPARATORS = {
    "tab": "\t",
    "comma": ",",
    "semicolon": ";",
    "colon": ":",
    "pipe": "|",
    "space": " ",
}


class ImportInputError(ValueError):
    """The uploaded file cannot be imported as a whole."""


class ImportTooLargeError(ImportInputError):
    """The uploaded file exceeds the byte limit."""


@dataclass(frozen=True)
class ParsedCard:
    line: int
    term: str
    term_key: str
    definition: str
    tags: str
    duplicate: bool = False
    kind: KnowledgeKind | None = None
    course: str | None = None
    course_id: str | None = None


@dataclass(frozen=True)
class RowError:
    line: int
    message: str


@dataclass(frozen=True)
class ParsedCards:
    total_rows: int
    rows: tuple[ParsedCard, ...]
    errors: tuple[RowError, ...]
    has_courses: bool = False
    has_kinds: bool = False


@dataclass(frozen=True)
class _Columns:
    front: int | None
    back: int | None
    tags: int | None
    kind: int | None = None
    course: int | None = None
    course_id: int | None = None
    special: frozenset[int] = frozenset()


def decode_import(content: bytes) -> str:
    if len(content) > MAX_IMPORT_BYTES:
        raise ImportTooLargeError(f"Import files are limited to {MAX_IMPORT_BYTES} bytes")
    try:
        return content.decode("utf-8-sig")
    except UnicodeDecodeError:
        raise ImportInputError("Import files must be UTF-8 text") from None


def _metadata_entry(line: str) -> tuple[str, str] | None:
    if not line.startswith("#") or ":" not in line:
        return None
    key, _, value = line[1:].partition(":")
    key = " ".join(key.strip().lower().split())
    if key not in _METADATA_KEYS:
        return None
    return key, value.strip()


def _kept_lines(text: str) -> tuple[list[str], list[int], dict[str, str]]:
    """Drop leading Anki metadata lines while remembering each kept line's original number."""
    lines: list[str] = []
    numbers: list[int] = []
    metadata: dict[str, str] = {}
    data_started = False
    for number, line in enumerate(text.replace("\r\n", "\n").split("\n"), start=1):
        if not data_started:
            entry = _metadata_entry(line)
            if entry is not None:
                metadata[entry[0]] = entry[1]
                continue
        if line.strip():
            data_started = True
        lines.append(line)
        numbers.append(number)
    return lines, numbers, metadata


def _outside_counts(line: str) -> tuple[int, int]:
    """Tabs and commas outside quoted CSV fields on one line."""
    tabs = commas = 0
    in_quotes = False
    index = 0
    while index < len(line):
        char = line[index]
        if char == '"':
            if in_quotes and index + 1 < len(line) and line[index + 1] == '"':
                index += 2
                continue
            in_quotes = not in_quotes
        elif not in_quotes:
            if char == "\t":
                tabs += 1
            elif char == ",":
                commas += 1
        index += 1
    return tabs, commas


def _delimiter(lines: list[str], metadata: dict[str, str]) -> str:
    declared = metadata.get("separator", "").strip().lower()
    # A spreadsheet pads the header line with empty cells when it saves the file.
    declared = declared.rstrip(",;\t ") or declared[:1]
    if declared:
        if declared in _SEPARATORS:
            return _SEPARATORS[declared]
        if len(declared) == 1:
            return declared
    sample = [line for line in lines if line.strip()][:5]
    text = "\n".join(sample)
    tabs = sum(_outside_counts(line)[0] for line in sample)
    best = ","
    best_score: tuple[int, int, int, int] | None = None
    for candidate in ("\t", ","):
        try:
            records = list(csv.reader(io.StringIO(text), delimiter=candidate))
        except csv.Error:
            continue
        widths = [len(record) for record in records]
        if not widths:
            continue
        valid = sum(1 for width in widths if 2 <= width <= 3)
        split = sum(1 for width in widths if width > 1)
        consistent = max(widths.count(width) for width in set(widths))
        score = (valid, split, consistent, tabs if candidate == "\t" else 0)
        if best_score is None or score > best_score:
            best_score = score
            best = candidate
    return best


def _column_number(value: str | None) -> int | None:
    if value is None:
        return None
    try:
        number = int(value.strip())
    except ValueError:
        return None
    return number - 1 if number >= 1 else None


def _column_labels(value: str | None, delimiter: str) -> list[str]:
    if not value:
        return []
    candidates = [delimiter] + [item for item in ("\t", ",", ";", "|", " ") if item != delimiter]
    for candidate in candidates:
        try:
            record = next(csv.reader([value], delimiter=candidate), None)
        except csv.Error:
            continue
        if record and (len(record) > 1 or candidate == delimiter):
            return [label.strip().casefold() for label in record]
    return [value.strip().casefold()]


def _columns(metadata: dict[str, str], delimiter: str) -> _Columns | None:
    notetype = _column_number(metadata.get("notetype column"))
    deck = _column_number(metadata.get("deck column"))
    guid = _column_number(metadata.get("guid column"))
    tags = _column_number(metadata.get("tags column"))
    labels = _column_labels(metadata.get("columns"), delimiter)
    excluded = {index for index in (notetype, deck, guid) if index is not None}
    front = back = None
    kind = course = course_id = None
    if labels:
        if tags is None and "tags" in labels:
            tags = labels.index("tags")
        for name, declared in (("notetype", notetype), ("deck", deck), ("guid", guid)):
            if declared is None and name in labels:
                excluded.add(labels.index(name))
        for name in ("front", "back"):
            if name in labels:
                index = labels.index(name)
                if index not in excluded and index != tags:
                    if name == "front":
                        front = index
                    else:
                        back = index
        for name in ("kind", "course", "course_id"):
            if name in labels:
                index = labels.index(name)
                if index not in excluded and index != tags:
                    if name == "kind":
                        kind = index
                    elif name == "course":
                        course = index
                    else:
                        course_id = index
    mapped = {index for index in (kind, course, course_id) if index is not None}
    if not excluded and not mapped and tags is None and front is None and back is None:
        return None
    special = excluded | mapped | ({tags} if tags is not None else set())
    return _Columns(
        front=front,
        back=back,
        tags=tags,
        kind=kind,
        course=course,
        course_id=course_id,
        special=frozenset(special),
    )


def _row_error(line: int, message: str) -> RowError:
    return RowError(line=line, message=message)


def _records(lines: list[str], numbers: list[int], delimiter: str) -> Iterator[tuple[int, list[str]]]:
    reader = csv.reader(io.StringIO("\n".join(lines)), delimiter=delimiter, strict=True)
    start = 0
    try:
        for record in reader:
            yield numbers[start], record
            # line_num counts physical lines consumed, including quoted continuations.
            start = reader.line_num
    except csv.Error as exc:
        if str(exc) == "unexpected end of data":
            reason = "a quotation mark is opened but never closed"
        elif "expected after" in str(exc):
            reason = "extra characters after the closing quotation mark"
        else:
            reason = "invalid CSV text"
        raise ImportInputError(f"Line {numbers[start]}: {reason}") from None


def _fields(record: list[str], columns: _Columns | None) -> tuple[str, str, str] | None:
    """The front, back and tags cells of a record, or None when it has no front/back pair."""
    if columns is None:
        if len(record) < 2 or len(record) > 3:
            return None
        return record[0], record[1], record[2] if len(record) == 3 else ""
    available = [index for index in range(len(record)) if index not in columns.special]
    front = columns.front
    back = columns.back
    if front is None and back is None:
        if len(available) < 2:
            return None
        front, back = available[0], available[1]
    elif front is None:
        candidates = [index for index in available if index != back]
        if not candidates:
            return None
        front = candidates[0]
    elif back is None:
        candidates = [index for index in available if index != front]
        if not candidates:
            return None
        back = candidates[0]
    if front is None or back is None or front >= len(record) or back >= len(record):
        return None
    tags = record[columns.tags] if columns.tags is not None and columns.tags < len(record) else ""
    return record[front], record[back], tags


def _cell(record: list[str], index: int | None) -> str:
    if index is None or index >= len(record):
        return ""
    return record[index]


def parse_cards(content: bytes) -> ParsedCards:
    """Decode and parse an import file; whole-file problems raise `ImportInputError`."""
    text = decode_import(content)
    lines, numbers, metadata = _kept_lines(text)
    delimiter = _delimiter(lines, metadata)
    columns = _columns(metadata, delimiter)
    kind_column = columns.kind if columns is not None else None
    course_column = columns.course if columns is not None else None
    course_id_column = columns.course_id if columns is not None else None
    has_kinds = kind_column is not None
    has_courses = course_column is not None or course_id_column is not None
    csv.field_size_limit(MAX_IMPORT_BYTES)
    rows: list[ParsedCard] = []
    errors: list[RowError] = []
    seen: dict[str, tuple[tuple[object, ...], int]] = {}
    total_rows = 0

    for line, record in _records(lines, numbers, delimiter):
        if not any(cell.strip() for cell in record):
            continue
        total_rows += 1
        if total_rows > MAX_IMPORT_ROWS:
            raise ImportInputError(f"Import files are limited to {MAX_IMPORT_ROWS} rows")
        if any("\x00" in cell for cell in record):
            errors.append(_row_error(line, "Contains a NUL character"))
            continue
        if columns is None and len(record) > 3:
            errors.append(_row_error(line, "Expected at most three columns (front, back, tags)"))
            continue
        fields = _fields(record, columns)
        if fields is None:
            errors.append(_row_error(line, "Expected front and back columns"))
            continue
        term = " ".join(fields[0].split())
        definition = fields[1] if has_kinds else fields[1].strip()
        tags = " ".join(fields[2].split())
        kind: KnowledgeKind | None = None
        if kind_column is not None:
            kind_text = _cell(record, kind_column).strip()
            if kind_text:
                try:
                    kind = KnowledgeKind(kind_text)
                except ValueError:
                    errors.append(_row_error(line, f"Unknown kind: {kind_text}"))
                    continue
        course = (_cell(record, course_column).strip() or None) if has_courses else None
        course_id = (_cell(record, course_id_column).strip() or None) if has_courses else None
        if not term:
            errors.append(_row_error(line, "Front is blank"))
            continue
        if len(term) > MAX_IMPORT_TERM_CHARS:
            errors.append(_row_error(line, f"Front exceeds {MAX_IMPORT_TERM_CHARS} characters"))
            continue
        if not definition and not has_kinds:
            errors.append(_row_error(line, "Back is blank"))
            continue
        if len(definition) > MAX_IMPORT_DEFINITION_CHARS:
            errors.append(_row_error(line, f"Back exceeds {MAX_IMPORT_DEFINITION_CHARS} characters"))
            continue
        if len(tags) > MAX_IMPORT_TAGS_CHARS:
            errors.append(_row_error(line, f"Tags exceed {MAX_IMPORT_TAGS_CHARS} characters"))
            continue
        term_key = normalize_key(term)
        if not term_key:
            errors.append(_row_error(line, "Front is blank"))
            continue
        payload = (definition, tags, kind.value if kind is not None else None, course, course_id)
        previous = seen.get(term_key)
        if previous is not None:
            if previous[0] == payload:
                rows.append(
                    ParsedCard(
                        line,
                        term,
                        term_key,
                        definition,
                        tags,
                        duplicate=True,
                        kind=kind,
                        course=course,
                        course_id=course_id,
                    )
                )
            else:
                errors.append(_row_error(line, f"Term already appears on line {previous[1]} with different content"))
            continue
        seen[term_key] = (payload, line)
        rows.append(ParsedCard(line, term, term_key, definition, tags, kind=kind, course=course, course_id=course_id))

    errors.sort(key=lambda error: error.line)
    return ParsedCards(
        total_rows=total_rows,
        rows=tuple(rows),
        errors=tuple(errors),
        has_courses=has_courses,
        has_kinds=has_kinds,
    )
