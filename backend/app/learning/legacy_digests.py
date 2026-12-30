"""Reconstruct the chapter marks of stored v1 outlines during placement."""

from __future__ import annotations

import hashlib
import re

from app.learning.chapters import MAX_TITLE_CHARS, Chapter
from app.learning.quiz_store import ChapterPlace

_LINK = re.compile(r"!?\[([^\]]*)\]\([^)]*\)")
_MARKUP = re.compile(r"[*_`]+")
_IMAGE = re.compile(r"!\[[^\]]*\]\([^)]*\)|<img\b[^>]*>", re.IGNORECASE)
_LIST_MARKER = re.compile(r"^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+", re.MULTILINE)
_ESCAPE = re.compile(r"\\([!-/:-@\[-`{-~]|$)", re.MULTILINE)
_MARKS_AND_SPACE = re.compile(r"[*_`~\s]+")


def legacy_title(chapter: Chapter) -> str:
    raw = chapter.raw_title if chapter.raw_title is not None else chapter.title
    return " ".join(_MARKUP.sub("", _LINK.sub(r"\1", raw)).split())[:MAX_TITLE_CHARS]


def legacy_digest(text: str) -> str:
    plain = _ESCAPE.sub(r"\1", _LIST_MARKER.sub("", _IMAGE.sub("", text)))
    return hashlib.sha256(_MARKS_AND_SPACE.sub("", plain).encode("utf-8", "surrogatepass")).hexdigest()


def is_legacy(digest: str) -> bool:
    return len(digest) == 64


class UpgradedOrigin(ChapterPlace):
    """This placement also identifies the original text, so both digests advance together."""
