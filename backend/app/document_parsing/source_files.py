"""Rules for source-material uploads: accepted types, stored names and subtitle encodings.

These rules are the single place that decides which extensions a new upload may use,
which filename is free in a note folder, and which text encoding a subtitle file
holds. Reading, validation, replacement and presigned uploads all call this module.
Stored notes keep the wider extension set (``ROLE_EXTENSIONS``) so an existing deck
still appears in its note's materials.
"""

from __future__ import annotations

import codecs
import os
from collections.abc import Iterable
from typing import Literal

from fastapi import HTTPException

from app.shared.file_saver import sanitize_filename

MaterialRole = Literal["slides", "media", "subtitle"]

VIDEO_EXTENSIONS = frozenset({".mp4", ".avi", ".mov", ".mkv", ".webm", ".flv", ".wmv", ".ts"})
AUDIO_EXTENSIONS = frozenset({".mp3", ".wav", ".m4a"})

SLIDES_EXTENSIONS = frozenset({".pdf", ".ppt", ".pptx", ".key"})
SUBTITLE_EXTENSIONS = frozenset({".srt", ".vtt", ".txt"})
MEDIA_EXTENSIONS = frozenset(VIDEO_EXTENSIONS | AUDIO_EXTENSIONS | {".ogg", ".flac", ".aac", ".mpeg", ".mpg"})
ROLE_EXTENSIONS: dict[str, frozenset[str]] = {
    "slides": SLIDES_EXTENSIONS,
    "media": MEDIA_EXTENSIONS,
    "subtitle": SUBTITLE_EXTENSIONS,
}
SOURCE_MATERIALS_FILE = ".source_materials.json"
RESERVED_FILES = frozenset(
    {
        "note.md",
        "note.html",
        "note_with_images.md",
        "pdf_manifest.json",
        SOURCE_MATERIALS_FILE,
        "transcription.vtt",
        "transcription.txt",
        "transcription.json",
    }
)

SLIDES_NEED_PDF = "PowerPoint and Keynote files need to be exported to PDF first. Choose the exported PDF."
SUBTITLE_UNREADABLE = "The text encoding of this subtitle file could not be recognized. Save it as UTF-8, then choose it again."

_CONVERTIBLE_SLIDES_EXTENSIONS = frozenset({".ppt", ".pptx", ".key"})
_UPLOAD_SLIDES_EXTENSIONS = frozenset({".pdf"})


def check_upload_type(filename: str, role: MaterialRole | None = None) -> None:
    """Reject a filename a new upload may not store for the given role.

    Office slide decks always get the export-to-PDF hint because a new slide source
    must be a readable PDF. A presigned upload has no role yet, so it only rejects
    those decks; a material replacement checks the stored role's accepted set.
    """
    extension = os.path.splitext(filename)[1].lower()
    if extension in _CONVERTIBLE_SLIDES_EXTENSIONS:
        raise HTTPException(status_code=400, detail=SLIDES_NEED_PDF)
    if role is None:
        return
    allowed = _UPLOAD_SLIDES_EXTENSIONS if role == "slides" else ROLE_EXTENSIONS.get(role, frozenset())
    if extension not in allowed:
        expected = ", ".join(sorted(allowed))
        raise HTTPException(status_code=400, detail=f"Unsupported file type for this material; allowed: {expected}")


def is_reserved_source_name(filename: str) -> bool:
    """Whether a note folder uses this name for generated files or transcription output."""
    if filename.lower() in RESERVED_FILES:
        return True
    return os.path.splitext(filename)[0].lower() == "transcription"


def available_source_name(filename: str, taken: Iterable[str]) -> str:
    """A free root filename for a new source, derived from the requested one.

    A taken name, a reserved name, a transcription output name or a media file whose
    stem matches another media file all get a numbered suffix: ``slides (2).pdf``.
    The stem is shortened so the result stays within 255 characters.
    """
    safe_name = sanitize_filename(filename)
    taken_lower = {name.lower() for name in taken}
    media_stems = {
        os.path.splitext(name)[0]
        for name in taken_lower
        if os.path.splitext(name)[1] in MEDIA_EXTENSIONS
    }
    stem, extension = os.path.splitext(safe_name)

    def fits(candidate_stem: str, suffix: str) -> str:
        room = max(0, 255 - len(suffix) - len(extension))
        return f"{candidate_stem[:room]}{suffix}{extension}"[:255]

    def usable(candidate: str) -> bool:
        lower = candidate.lower()
        if lower in taken_lower or lower in RESERVED_FILES:
            return False
        candidate_stem, candidate_extension = os.path.splitext(lower)
        if candidate_stem == "transcription":
            return False
        # A video keeps a converted <stem>.mp3 next to it, which would overwrite
        # a recording with the same stem.
        return not (candidate_extension in MEDIA_EXTENSIONS and candidate_stem in media_stems)

    candidate = fits(stem, "")
    if usable(candidate):
        return candidate
    number = 2
    while True:
        candidate = fits(stem, f" ({number})")
        if usable(candidate):
            return candidate
        number += 1


class SubtitleEncodingError(ValueError):
    """A subtitle file's text encoding could not be recognized."""


def _is_common_chinese(character: str) -> bool:
    """A GB2312-encodable character in the primary CJK or punctuation/full-width block."""
    try:
        encoded = character.encode("gb2312")
    except UnicodeEncodeError:
        return False
    return len(encoded) == 2 and (0xB0 <= encoded[0] <= 0xD7 or 0xA1 <= encoded[0] <= 0xA3)


def _mostly_common_chinese(text: str) -> bool:
    non_ascii = [character for character in text if ord(character) >= 0x80]
    if not non_ascii:
        return False
    common = sum(1 for character in non_ascii if _is_common_chinese(character))
    return common * 5 >= len(non_ascii) * 4


def _big5_bytes(character: str) -> bytes:
    try:
        return character.encode("big5hkscs")
    except UnicodeEncodeError:
        return b""


def _mostly_big5(text: str) -> bool:
    """Whether decoded text carries Big5 Chinese-text evidence.

    Common Big5 characters start at 0xA4-0xC6, punctuation and full-width forms at
    0xA1-0xA3. A double-byte character whose second byte falls in 0x40-0x7E proves
    the pairs are Big5: EUC-JP and EUC-KR always keep the second byte at 0xA1 or
    above. CJK characters must mostly touch another non-ASCII character so Western
    text that happens to decode into one isolated Chinese character stays out.
    """
    indices = [index for index, character in enumerate(text) if ord(character) >= 0x80]
    if not indices:
        return False
    common = 0
    has_ascii_trail = False
    for index in indices:
        encoded = _big5_bytes(text[index])
        if len(encoded) != 2:
            continue
        if 0xA1 <= encoded[0] <= 0xC6:
            common += 1
        if 0x40 <= encoded[1] <= 0x7E:
            has_ascii_trail = True
    if common * 5 < len(indices) * 4 or not has_ascii_trail:
        return False
    non_ascii = set(indices)
    adjacent = sum(1 for index in indices if index - 1 in non_ascii or index + 1 in non_ascii)
    return adjacent * 2 > len(indices)


_WESTERN_SYMBOLS = frozenset(
    "«»¿¡°€£©®™·\u00a0‘’‚“”„‹›–—―…•†‡‰ˆ˜"
)
_WESTERN_EXTRA_LETTERS = frozenset("ŒœŠšŽžŸƒ")


def _is_western_character(character: str) -> bool:
    codepoint = ord(character)
    return (
        0xC0 <= codepoint <= 0xFF
        or character in _WESTERN_EXTRA_LETTERS
        or character in _WESTERN_SYMBOLS
    )


def _mostly_western_text(text: str) -> bool:
    non_ascii = [character for character in text if ord(character) >= 0x80]
    if not non_ascii:
        return False
    western = sum(1 for character in non_ascii if _is_western_character(character))
    return western * 5 >= len(non_ascii) * 4


def _mostly_single_high_byte_runs(data: bytes) -> bool:
    runs: list[int] = []
    current = 0
    for byte in data:
        if byte >= 0x80:
            current += 1
        elif current:
            runs.append(current)
            current = 0
    if current:
        runs.append(current)
    singles = sum(1 for length in runs if length == 1)
    return bool(runs) and singles * 2 > len(runs)


def decode_uploaded_subtitle(data: bytes) -> str:
    """Decode uploaded subtitle bytes; an empty or unrecognized file asks for UTF-8."""
    if not data:
        raise HTTPException(status_code=400, detail=SUBTITLE_UNREADABLE)
    try:
        return decode_subtitle(data)
    except SubtitleEncodingError as exc:
        raise HTTPException(status_code=400, detail=SUBTITLE_UNREADABLE) from exc


def decode_subtitle(data: bytes) -> str:
    """Decode subtitle bytes with the supported encodings; never return mojibake.

    UTF-8 (with or without BOM) and UTF-16 with BOM decode directly. gb18030 decodes
    many other byte pairs into unrelated CJK characters, so a successful gb18030
    decode needs common-GB2312 evidence before it counts as GBK. A big5hkscs decode
    needs common-Big5 characters, CJK adjacency and one double-byte character with a
    second byte in 0x40-0x7E before it counts as Big5. cp1252 needs mostly single
    high-byte runs and mostly Western letters or common typography. Anything else
    raises SubtitleEncodingError asking the user to save the file as UTF-8.
    """
    if data.startswith(codecs.BOM_UTF8):
        try:
            return data.decode("utf-8-sig")
        except UnicodeDecodeError as exc:
            raise SubtitleEncodingError(SUBTITLE_UNREADABLE) from exc
    if data.startswith((codecs.BOM_UTF16_LE, codecs.BOM_UTF16_BE)):
        try:
            return data.decode("utf-16")
        except UnicodeDecodeError as exc:
            raise SubtitleEncodingError(SUBTITLE_UNREADABLE) from exc
    try:
        return data.decode("utf-8")
    except UnicodeDecodeError:
        pass
    try:
        gb18030_text = data.decode("gb18030")
    except UnicodeDecodeError:
        gb18030_text = None
    if gb18030_text is not None and _mostly_common_chinese(gb18030_text):
        return gb18030_text
    try:
        big5_text = data.decode("big5hkscs")
    except UnicodeDecodeError:
        big5_text = None
    if big5_text is not None and _mostly_big5(big5_text):
        return big5_text
    if _mostly_single_high_byte_runs(data):
        try:
            cp1252_text = data.decode("cp1252")
        except UnicodeDecodeError:
            cp1252_text = None
        if cp1252_text is not None and _mostly_western_text(cp1252_text):
            return cp1252_text
    raise SubtitleEncodingError(SUBTITLE_UNREADABLE)
