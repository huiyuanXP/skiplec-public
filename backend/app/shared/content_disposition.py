"""Build a `Content-Disposition` header whose file name survives any Unicode title."""

from __future__ import annotations

import os
import re
import unicodedata
from typing import Literal
from urllib.parse import quote

_DISALLOWED = '/\\:*?"<>|'
_MAX_NAME_BYTES = 240
_ALPHANUMERIC = re.compile(r"[A-Za-z0-9]")
_ZWJ = "\u200d"


def _is_control_or_surrogate(ch: str) -> bool:
    return unicodedata.category(ch) == "Cc" or 0xD800 <= ord(ch) <= 0xDFFF


def _clean_extension(extension: str) -> str:
    return "".join("_" if ch in _DISALLOWED or _is_control_or_surrogate(ch) else ch for ch in extension)


def _clean_stem(stem: str) -> str:
    parts: list[str] = []
    pending_space = False
    for ch in stem:
        if ch in _DISALLOWED or _is_control_or_surrogate(ch):
            if pending_space:
                parts.append(" ")
                pending_space = False
            parts.append("_")
        elif ch.isspace():
            pending_space = True
        elif unicodedata.category(ch) == "Cf" and ch != _ZWJ:
            continue
        else:
            if pending_space:
                parts.append(" ")
                pending_space = False
            parts.append(ch)
    return "".join(parts).strip(" .")


def _truncate_utf8(text: str, max_bytes: int) -> str:
    kept: list[str] = []
    used = 0
    for ch in text:
        size = len(ch.encode("utf-8"))
        if used + size > max_bytes:
            break
        kept.append(ch)
        used += size
    return "".join(kept)


def _ascii(text: str) -> str:
    return text.encode("ascii", "ignore").decode("ascii").strip(" .")


def content_disposition(
    file_name: str,
    *,
    fallback: str,
    disposition: Literal["attachment", "inline"] = "attachment",
) -> str:
    """A `Content-Disposition` value with a sanitized UTF-8 name and an ASCII fallback."""
    stem, extension = os.path.splitext(file_name)
    # An empty title arrives as `.md`: its only dot starts the extension, not a hidden name.
    if extension == "" and file_name.startswith(".") and "." not in file_name[1:]:
        stem, extension = "", file_name
    stem = _clean_stem(stem)
    extension = _clean_extension(extension)
    if all(ch in "_ ." for ch in stem):
        stem = _clean_stem(fallback)
    max_stem_bytes = max(_MAX_NAME_BYTES - len(extension.encode("utf-8")), 0)
    if len(stem.encode("utf-8")) > max_stem_bytes:
        stem = _truncate_utf8(stem, max_stem_bytes).strip(" .")
    ascii_stem = _ascii(stem)
    if not _ALPHANUMERIC.search(ascii_stem):
        ascii_stem = _ascii(fallback)
    ascii_extension = extension.encode("ascii", "ignore").decode("ascii")
    name = f"{stem}{extension}"
    ascii_name = f"{ascii_stem}{ascii_extension}"
    return f"{disposition}; filename=\"{ascii_name}\"; filename*=UTF-8''{quote(name, safe='')}"
