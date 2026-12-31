"""Locate a saved paper quote in the parsed layout, as block ids and UTF-16 offsets inside their source text.

The same locator serves the one-time migration of old DOM-path anchors and the browser upload route.
"""

from __future__ import annotations

import html
import re
from collections import Counter
from collections.abc import Iterable, Sequence
from dataclasses import dataclass, field
from functools import cached_property
from html.parser import HTMLParser
from itertools import accumulate
from typing import Any, NamedTuple

from pydantic import ValidationError

from app.notes.export_routes import _extract_mineru_layout

from . import storage_service, translation_service
from .lens_schemas import SelectionAnchor
from .upload_schemas import PaperReaderDocumentItem

FIGURE = "\ufffc"
FIGURE_TYPES = {"image", "chart", "figure", "fig"}
POINT_TEXT_CHARS = 24
# What JavaScript's `\s` and `trim()` cover. Offsets must agree with the browser, and Python's own
# notion of whitespace differs in a few characters.
JS_WHITESPACE = "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
# The reader rewrites `. . .` in a formula to `\ldots`, so its letters are no part of a comparison.
LDOTS = re.compile(r"\\ldots")
FORMULA_CLASSES = {"katex", "katex-mathml", "katex-html"}
VOID_TAGS = {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"}
# The reader renders these lowercase tags; it shows every other tag in paper text as written.
# Keep equal to PAPER_TYPESET_HTML_TAGS in frontend/lib/mineruSourceBlocks.ts.
TYPESET_TAGS = {"sup", "sub", "br", "b", "i", "em", "strong", "u", "s", "del", "ins", "mark", "small"}
_ENTITY = re.compile(r"&(?:[A-Za-z][A-Za-z0-9]{0,31}|#[0-9]{1,7}|#[xX][0-9A-Fa-f]{1,6});")


class PaperTextUnavailable(RuntimeError):
    """The layout or translation store of a paper could not be read just now."""


class _TextContent(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.text = ""

    def handle_data(self, data: str) -> None:
        self.text += data


def block_source_text(block: dict[str, Any]) -> str:
    """The text that anchor offsets of a layout block count in."""
    text = str(block.get("text") or "")
    if block.get("type") == "table" and block.get("html"):
        parser = _TextContent()
        parser.feed(block["html"])
        parser.close()
        return text + parser.text.translate(dict.fromkeys(map(ord, JS_WHITESPACE)))
    if str(block.get("type")).lower() in FIGURE_TYPES:
        return FIGURE + text
    return text


def _utf16_length(text: str) -> int:
    return len(text) + sum(char > "\uffff" for char in text)


def point_text(source: str, offset: int, side: str) -> str:
    """The text an anchor point stores: what follows a start, or what precedes an end."""
    units = source.encode("utf-16-le", "surrogatepass")
    if side == "start":
        return units[2 * offset :].decode("utf-16-le", "surrogatepass")[:POINT_TEXT_CHARS]
    return units[: 2 * offset].decode("utf-16-le", "surrogatepass")[-POINT_TEXT_CHARS:]


class _Unit(NamedTuple):
    """One decoded text character and the raw source interval it comes from."""

    char: str
    start: int
    end: int
    ignored: bool = False


def _tag_end(text: str, start: int) -> int | None:
    if text.startswith("<!--", start):
        end = text.find("-->", start + 4)
        return None if end < 0 else end + 3
    index = start + 1
    length = len(text)
    if index < length and text[index] == "/":
        index += 1
    if index >= length or not (text[index].isascii() and text[index].isalpha()):
        return None
    name_start = index
    index += 1
    while index < length and text[index].isascii() and (text[index].isalnum() or text[index] in "-:_"):
        index += 1
    if text[name_start:index] not in TYPESET_TAGS:
        return None
    if index < length and text[index] not in " \t\n\r/>":
        return None
    quote: str | None = None
    while index < length:
        char = text[index]
        if quote:
            if char == quote:
                quote = None
        elif char in "\"'":
            quote = char
        elif char == ">":
            return index + 1
        elif char == "<":
            return None
        index += 1
    return None


def _entity_at(text: str, start: int) -> tuple[str, int] | None:
    match = _ENTITY.match(text, start)
    if not match:
        return None
    decoded = html.unescape(match.group(0))
    if decoded == match.group(0):
        return None
    return decoded, match.end()


def _mark_ignored(units: Sequence[_Unit], raw: str) -> list[_Unit]:
    ranges = [(match.start(), match.end()) for match in LDOTS.finditer(raw)]
    if not ranges:
        return [_Unit(unit.char, unit.start, unit.end, False) for unit in units]
    return [
        _Unit(unit.char, unit.start, unit.end, any(low <= unit.start < high for low, high in ranges)) for unit in units
    ]


def _decode_source(raw: str) -> list[_Unit]:
    """Typesetting tags vanish and entities decode; every other tag and less-than sign stays text."""
    units: list[_Unit] = []
    index = 0
    length = len(raw)
    while index < length:
        if raw[index] == "<":
            end = _tag_end(raw, index)
            if end is not None:
                index = end
                continue
        if raw[index] == "&":
            entity = _entity_at(raw, index)
            if entity is not None:
                decoded, end = entity
                units.extend(_Unit(char, index, end) for char in decoded)
                index = end
                continue
        units.append(_Unit(raw[index], index, index + 1))
        index += 1
    return _mark_ignored(units, raw)


def _decode_plain(raw: str) -> list[_Unit]:
    units = [_Unit(char, index, index + 1) for index, char in enumerate(raw)]
    return _mark_ignored(units, raw)


def _comparable(units: Sequence[_Unit]) -> tuple[str, list[int]]:
    """The letters, digits and figures of decoded units, case folded, and each one's unit index."""
    chars: list[str] = []
    indexes: list[int] = []
    for index, unit in enumerate(units):
        if unit.ignored:
            continue
        if unit.char == FIGURE or unit.char.isalnum():
            for folded in unit.char.casefold():
                chars.append(folded)
                indexes.append(index)
    return "".join(chars), indexes


class QuotePart(NamedTuple):
    part: str
    text: str


class _QuoteParser(HTMLParser):
    """Splits saved HTML into the paper's own text and one part per translation inside it."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        # Open elements as (tag, what its text counts as, translation number or 0 for the paper).
        self.open: list[tuple[str, str, int]] = [("", "text", 0)]
        self.translations = 0
        self.parts: list[tuple[int, str]] = []

    def _add(self, text: str, translation: int) -> None:
        if self.parts and self.parts[-1][0] == translation:
            text = self.parts.pop()[1] + text
        self.parts.append((translation, text))

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        _, content, translation = self.open[-1]
        attributes = dict(attrs)
        classes = set((attributes.get("class") or "").split())
        if "data-mineru-note" in attributes or "data-mineru-transient" in attributes or tag == "button":
            content = "skipped"
        elif content == "text" and (tag == "img" or "data-image-replacement" in attributes):
            self._add(FIGURE, translation)
            content = "skipped"
        elif content == "text" and classes & FORMULA_CLASSES:
            content = "formula"
        elif content == "formula" and tag == "annotation" and attributes.get("encoding") == "application/x-tex":
            content = "text"
        elif content == "text" and "immersive-translate-target-wrapper" in classes:
            self.translations += 1
            translation = self.translations
        if tag not in VOID_TAGS:
            self.open.append((tag, content, translation))

    def handle_endtag(self, tag: str) -> None:
        for index in range(len(self.open) - 1, 0, -1):
            if self.open[index][0] == tag:
                del self.open[index:]
                return

    def handle_data(self, data: str) -> None:
        _, content, translation = self.open[-1]
        if content == "text":
            self._add(data, translation)


def quote_parts(annotation: dict[str, Any]) -> list[QuotePart]:
    """What the entry quotes, in reading order; parts without a comparable character are left out."""
    html_text = str(annotation.get("selectedHtml") or "")
    if html_text.strip():
        parser = _QuoteParser()
        parser.feed(html_text)
        parser.close()
        parts = [QuotePart("translation" if number else "source", text) for number, text in parser.parts]
    else:
        parts = [QuotePart("source", str(annotation.get("selectedText") or ""))]
    return [part for part in parts if _comparable(_decode_plain(part.text))[0]]


class Match(NamedTuple):
    position: int
    start: dict[str, Any]
    end: dict[str, Any]


class _Passage:
    """The decoded text of consecutive entries, every unit traceable to its entry and source span."""

    def __init__(self, part: str, entries: Sequence[tuple[str, str, Sequence[_Unit]]]) -> None:
        self.part = part
        self.entries = list(entries)
        self.units: list[_Unit] = []
        self.unit_entries: list[int] = []
        for entry_index, (_, _, units) in enumerate(self.entries):
            for unit in units:
                self.units.append(unit)
                self.unit_entries.append(entry_index)
        self.entry_utf16_starts = [0, *accumulate(_utf16_length(source) for _, source, _ in self.entries)][:-1]

    def _point(self, unit_index: int, side: str) -> dict[str, Any]:
        entry_index = self.unit_entries[unit_index]
        entry_id, source, _ = self.entries[entry_index]
        unit = self.units[unit_index]
        offset = _utf16_length(source[: unit.start if side == "start" else unit.end])
        return {"blockId": entry_id, "part": self.part, "offset": offset, "text": point_text(source, offset, side)}

    def _position(self, unit_index: int) -> int:
        entry_index = self.unit_entries[unit_index]
        _, source, _ = self.entries[entry_index]
        return self.entry_utf16_starts[entry_index] + _utf16_length(source[: self.units[unit_index].start])

    def _extend(self, unit_index: int, step: int, punctuation: Iterable[str]) -> int:
        for char in punctuation:
            if char.isspace():
                continue
            probe = unit_index + step
            while 0 <= probe < len(self.units) and self.units[probe].char.isspace():
                probe += step
            if not 0 <= probe < len(self.units) or self.units[probe].char != char:
                break
            unit_index = probe
        return unit_index

    def matches(self, quote: str) -> list[Match]:
        quote_units = _decode_plain(quote)
        needle, quote_indexes = _comparable(quote_units)
        haystack, indexes = _comparable(self.units)
        if not needle or not haystack:
            return []
        before = quote[: quote_units[quote_indexes[0]].start]
        after = quote[quote_units[quote_indexes[-1]].end :]
        found: list[Match] = []
        at = haystack.find(needle)
        while at >= 0:
            first = self._extend(indexes[at], -1, reversed(before))
            last = self._extend(indexes[at + len(needle) - 1], 1, after)
            found.append(Match(self._position(first), self._point(first, "start"), self._point(last, "end")))
            at = haystack.find(needle, at + 1)
        return found


def _block_source_units(block: dict[str, Any]) -> tuple[_Unit, ...]:
    text = str(block.get("text") or "")
    if block.get("type") == "table" and block.get("html"):
        parser = _TextContent()
        parser.feed(block["html"])
        parser.close()
        cells = parser.text.translate(dict.fromkeys(map(ord, JS_WHITESPACE)))
        units = _decode_source(text)
        offset = len(text)
        units.extend(_Unit(char, offset + index, offset + index + 1) for index, char in enumerate(cells))
        return tuple(_mark_ignored(units, text + cells))
    if str(block.get("type")).lower() in FIGURE_TYPES:
        units = [_Unit(FIGURE, 0, 1)]
        units.extend(_Unit(unit.char, unit.start + 1, unit.end + 1) for unit in _decode_source(text))
        return tuple(_mark_ignored(units, FIGURE + text))
    return tuple(_decode_source(text))


@dataclass(frozen=True)
class PaperText:
    """What anchors of one paper can point into, by id and in layout order."""

    blocks: dict[str, str]
    translations: dict[str, str]
    identified: frozenset[str] = frozenset()
    source_units: dict[str, tuple[_Unit, ...]] | None = field(default=None, repr=False, compare=False)
    translation_units: dict[str, tuple[_Unit, ...]] | None = field(default=None, repr=False, compare=False)

    @cached_property
    def _units_by_block(self) -> dict[str, tuple[_Unit, ...]]:
        if self.source_units is not None:
            return self.source_units
        return {block_id: tuple(_decode_source(text)) for block_id, text in self.blocks.items()}

    @cached_property
    def _units_by_translation(self) -> dict[str, tuple[_Unit, ...]]:
        if self.translation_units is not None:
            return self.translation_units
        return {entry_id: tuple(_decode_plain(text)) for entry_id, text in self.translations.items()}

    @cached_property
    def _ambiguous_block_ids(self) -> frozenset[str]:
        keys = {
            block_id: _comparable(self._units_by_block[block_id])[0]
            for block_id in self.blocks
            if block_id not in self.identified and not self.blocks[block_id].startswith(FIGURE)
        }
        counts = Counter(key for key in keys.values() if key)
        return frozenset(block_id for block_id, key in keys.items() if key and counts[key] > 1)

    def is_ambiguous(self, block_id: str) -> bool:
        base_id = block_id.partition(":cell:")[0]
        if base_id in self.identified or self.blocks.get(base_id, "").startswith(FIGURE):
            return False
        return base_id in self._ambiguous_block_ids

    def _source_passage(self, block_ids: Sequence[str]) -> _Passage:
        return _Passage(
            "source",
            [(block_id, self.blocks[block_id], self._units_by_block[block_id]) for block_id in block_ids],
        )

    def source_matches(self, quote: str, block_ids: list[str]) -> list[Match]:
        found = self._source_passage(block_ids).matches(quote)
        if found:
            return found
        order = list(self.blocks)
        between = order[order.index(block_ids[0]) : order.index(block_ids[-1]) + 1]
        return self._source_passage(between).matches(quote)

    def translation_matches(self, quote: str, block_ids: list[str]) -> list[Match]:
        # A table is translated per cell, under the ids `<block id>:cell:<row>:<column>`.
        return [
            match
            for entry_id, text in self.translations.items()
            if entry_id.partition(":cell:")[0] in block_ids
            for match in _Passage("translation", [(entry_id, text, self._units_by_translation[entry_id])]).matches(
                quote
            )
        ]


def _saved_position(anchor: Any) -> int | None:
    """The saved offset where it counts from the start of a block: in the block's first text node."""
    start = anchor.get("start") if isinstance(anchor, dict) else None
    if not isinstance(start, dict):
        return None
    path, offset = start.get("path"), start.get("offset")
    in_first_text = isinstance(path, list) and len(path) == 2 and path[1] == 0
    return offset if in_first_text and isinstance(offset, int) else None


def _choose(matches: list[Match], near: int | None) -> Match | None:
    if len(matches) <= 1:
        return matches[0] if matches else None
    if near is None:
        return None
    nearest, second = sorted(matches, key=lambda match: abs(match.position - near))[:2]
    return None if abs(nearest.position - near) == abs(second.position - near) else nearest


def locate(annotation: dict[str, Any], paper: PaperText) -> dict[str, Any] | None:
    """The anchor of a saved quote in the paper, or None when its position cannot be told."""
    named = set(annotation.get("blockIds") or [])
    block_ids = [block_id for block_id in paper.blocks if block_id in named]
    parts = quote_parts(annotation)
    if not block_ids or not parts:
        return None
    quote = "".join(part.text for part in parts if part.part == "source")
    in_source = paper.source_matches(quote, block_ids) if quote else []
    near = _saved_position(annotation.get("anchor"))

    def match_of(part: QuotePart) -> Match | None:
        if part.part == "translation":
            return _choose(paper.translation_matches(part.text, block_ids), None)
        return _choose(in_source, near)

    if not in_source and all(part.part == "source" for part in parts):
        # A selection made inside one translation is saved without the element that marks it.
        parts = [QuotePart("translation", quote)]
    first, last = match_of(parts[0]), match_of(parts[-1])
    if not first or not last:
        return None
    if paper.is_ambiguous(first.start["blockId"]) or paper.is_ambiguous(last.end["blockId"]):
        return None
    return {"start": first.start, "end": last.end}


def anchor_is_current(anchor: Any) -> bool:
    """Whether an anchor value is already the block-offset format this version stores."""
    if anchor is None:
        return True
    try:
        SelectionAnchor.model_validate(anchor)
    except ValidationError:
        return False
    return True


def _read_layout_blocks(
    payload: dict[str, Any],
) -> tuple[dict[str, str], dict[str, tuple[_Unit, ...]], frozenset[str]]:
    blocks: dict[str, str] = {}
    source_units: dict[str, tuple[_Unit, ...]] = {}
    identified: set[str] = set()
    for page in _extract_mineru_layout(payload)["pages"]:
        for block in page["blocks"]:
            block_id = block["id"]
            blocks[block_id] = block_source_text(block)
            source_units[block_id] = _block_source_units(block)
            block_type = block.get("type")
            if str(block_type).lower() in FIGURE_TYPES or (block_type == "table" and block.get("html")):
                identified.add(block_id)
    return blocks, source_units, frozenset(identified)


def load_paper_text(username: str, item: PaperReaderDocumentItem) -> PaperText:
    # The layout is parsed from the stored file directly: the reader's own accessor also registers
    # artifacts, and a rehearsal must leave storage and database untouched.
    try:
        payload = (
            storage_service.read_document_json(username, item.task_id, item.json_file_name)
            if item.json_file_name
            else {}
        )
    except FileNotFoundError:
        payload = {}
    except Exception as exc:
        raise PaperTextUnavailable("The paper layout could not be read") from exc
    try:
        blocks, source_units, identified = _read_layout_blocks(payload)
    except Exception as exc:
        raise PaperTextUnavailable("The paper layout could not be read") from exc
    try:
        store = translation_service.read_translation_store(username, item.task_id, item.file_name)
        stored = translation_service.visible_translations(store, item.file_name)
    except Exception as exc:
        raise PaperTextUnavailable("The paper translations could not be read") from exc
    return PaperText(
        blocks,
        {entry_id: text.strip(JS_WHITESPACE) for entry_id, text in stored.items()},
        identified=identified,
        source_units=source_units,
    )
