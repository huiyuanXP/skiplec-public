"""Locate text in a source document: the one matcher behind term highlighting,
term verification and quiz grounding.

`locate` finds one needle (exact first, then after Unicode and whitespace
normalization). `find_terms` finds every occurrence of many terms in one pass.
Both report offsets into the original, un-normalized text.
"""

from __future__ import annotations

import bisect
import re
import unicodedata
from collections.abc import Iterator, Sequence
from dataclasses import dataclass
from typing import Literal

# Scripts that separate words with spaces. CJK text is excluded on purpose:
# a Latin term inside Chinese prose has no space around it.
_WORD_CHARS = "0-9A-Za-z_À-ɏͰ-ϿЀ-ӿ"
_WORD_CHAR = re.compile(f"[{_WORD_CHARS}]")


@dataclass(frozen=True)
class SourceMatch:
    start: int
    end: int
    method: Literal["exact", "normalized"]


@dataclass(frozen=True)
class TermSpec:
    key: str
    term: str


@dataclass(frozen=True)
class TermOccurrence:
    key: str
    start: int
    end: int


@dataclass(frozen=True)
class _Normalized:
    """Normalized text plus, per normalized character, its span in the original."""

    text: str
    starts: tuple[int, ...]
    ends: tuple[int, ...]


def _clusters(text: str) -> Iterator[tuple[int, int]]:
    """Yield (start, end) of each base character with its combining marks."""
    start = 0
    for index in range(1, len(text) + 1):
        if index == len(text) or not unicodedata.combining(text[index]):
            yield start, index
            start = index


def _normalize(text: str, *, casefold: bool) -> _Normalized:
    chars: list[str] = []
    starts: list[int] = []
    ends: list[int] = []
    for start, end in _clusters(text):
        normalized = unicodedata.normalize("NFKC", text[start:end])
        if casefold:
            normalized = normalized.casefold()
        for char in normalized:
            if char.isspace():
                if chars and chars[-1] == " ":
                    ends[-1] = end
                else:
                    chars.append(" ")
                    starts.append(start)
                    ends.append(end)
            else:
                chars.append(char)
                starts.append(start)
                ends.append(end)
    return _Normalized("".join(chars), tuple(starts), tuple(ends))


def normalize_key(text: str) -> str:
    """Canonical form for term identity: width, case and whitespace folded."""
    return _normalize(text, casefold=True).text.strip()


def _is_word_char(char: str) -> bool:
    return _WORD_CHAR.fullmatch(char) is not None


def _is_whole_word(text: str, start: int, end: int) -> bool:
    if _is_word_char(text[start]) and start > 0 and _is_word_char(text[start - 1]):
        return False
    return not (_is_word_char(text[end - 1]) and end < len(text) and _is_word_char(text[end]))


def _find(text: str, needle: str, *, whole_word: bool) -> tuple[int, int] | None:
    position = text.find(needle)
    while position != -1:
        end = position + len(needle)
        if not whole_word or _is_whole_word(text, position, end):
            return position, end
        position = text.find(needle, position + 1)
    return None


def locate(
    source: str,
    needle: str,
    *,
    whole_word: bool = False,
    ignore_case: bool = False,
) -> SourceMatch | None:
    """Find `needle` in `source`: exact first, then width/whitespace normalized.

    `whole_word` rejects hits that continue a Latin/Greek/Cyrillic word.
    `ignore_case` applies to the normalized stage.
    """
    if not needle.strip():
        return None
    hit = _find(source, needle, whole_word=whole_word)
    if hit is not None:
        return SourceMatch(hit[0], hit[1], "exact")

    normalized_needle = _normalize(needle, casefold=ignore_case).text.strip()
    if not normalized_needle:
        return None
    normalized = _normalize(source, casefold=ignore_case)
    hit = _find(normalized.text, normalized_needle, whole_word=whole_word)
    if hit is None:
        return None
    return SourceMatch(normalized.starts[hit[0]], normalized.ends[hit[1] - 1], "normalized")


def to_utf16_offsets(text: str, indices: Sequence[int]) -> list[int]:
    """Convert Python string indices to UTF-16 code-unit offsets.

    Browsers index text in UTF-16, where a character outside the Basic
    Multilingual Plane (emoji, math alphanumerics) takes two units.
    """
    astral = [position for position, char in enumerate(text) if ord(char) > 0xFFFF]
    return [index + bisect.bisect_left(astral, index) for index in indices]


def _term_pattern(term: str) -> str:
    before = f"(?<![{_WORD_CHARS}])" if _is_word_char(term[0]) else ""
    after = f"(?![{_WORD_CHARS}])" if _is_word_char(term[-1]) else ""
    return f"{before}{re.escape(term)}{after}"


def find_terms(text: str, terms: Sequence[TermSpec]) -> list[TermOccurrence]:
    """Every whole-word, case-insensitive occurrence of any term, in text order.

    Overlaps resolve to the leftmost hit, longest term first.
    """
    keys_by_term: dict[str, str] = {}
    for spec in terms:
        normalized_term = normalize_key(spec.term)
        if normalized_term:
            keys_by_term.setdefault(normalized_term, spec.key)
    if not keys_by_term or not text:
        return []

    normalized = _normalize(text, casefold=True)
    # Substring search is cheap; only terms present in the text enter the regex alternation.
    present = [term for term in keys_by_term if term in normalized.text]
    if not present:
        return []
    pattern = re.compile("|".join(_term_pattern(term) for term in sorted(present, key=len, reverse=True)))
    return [
        TermOccurrence(
            key=keys_by_term[hit.group(0)],
            start=normalized.starts[hit.start()],
            end=normalized.ends[hit.end() - 1],
        )
        for hit in pattern.finditer(normalized.text)
    ]
