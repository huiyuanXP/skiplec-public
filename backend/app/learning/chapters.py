"""Chapters of a Markdown note: its H2 sections, numbered in document order.

The note editor and the reader number the H2 headings their Markdown renderers produce, so
a chapter index names the same section on every side. This reads headings the way those
renderers do: `##` lines indented by up to three spaces, and lines underlined with dashes;
text inside code, display math, HTML blocks, lists, quotes and tables starts no chapter.
Text before the first H2 (the title and intro) belongs to no chapter; a note without any
H2 is one chapter.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field, replace
from itertools import pairwise

from markdown_it import MarkdownIt
from mdit_py_plugins.texmath import texmath_plugin

from app.learning.service import PointNames

# A note reports at most this many chapters; the reader tracks the same number.
MAX_CHAPTERS = 60
MAX_TITLE_CHARS = 200
# A note is split into chapters from at most this much of its text.
MAX_NOTE_CHARS = 300_000


def _parser() -> MarkdownIt:
    parser = MarkdownIt("commonmark").enable(["table", "strikethrough"])
    return parser.use(texmath_plugin, delimiters="dollars").use(texmath_plugin, delimiters="brackets")


# Splitting a note only needs inline parsing for its headings.
_BLOCKS = _parser().disable("inline")
MARKDOWN = _parser()
_NEWLINE = re.compile(r"\r\n|\n|\r")


@dataclass(frozen=True)
class Chapter:
    index: int
    title: str
    text: str
    # On the last listed chapter: the note's text after it, when the note has more chapters than are listed.
    unlisted: str = ""
    # A stored title may have been shortened after removing symbols from the original heading.
    raw_title: str | None = field(default=None, compare=False, repr=False)


def _plain_title(raw: str) -> str:
    # The shared chapter-count cases treat whitespace wrapped in emphasis as an empty heading.
    if re.fullmatch(r"(\*{1,3}|_{1,3})\s+\1", raw):
        return ""
    parts: list[str] = []
    for token in MARKDOWN.parseInline(raw)[0].children or ():
        if token.type in ("softbreak", "hardbreak"):
            parts.append(" ")
        elif token.info == "entity" and token.content.isspace():
            parts.append(token.markup)
        elif token.type.startswith("math_"):
            closing = r"\)" if token.markup == r"\(" else token.markup
            parts.append(token.markup + token.content + closing)
        else:
            parts.append(token.content)
    return " ".join("".join(parts).split())[:MAX_TITLE_CHARS]


@dataclass(frozen=True)
class _Heading:
    level: int
    title: str
    raw: str
    # The heading's first line, and the first line after it.
    start: int
    end: int


def _headings(markdown: str) -> list[_Heading]:
    """The headings with text outside lists and quotes, in document order."""
    tokens = _BLOCKS.parse(markdown)
    return [
        _Heading(int(token.tag[1:]), title, inline.content, *token.map)
        for token, inline in pairwise(tokens)
        if token.type == "heading_open"
        and token.tag in ("h1", "h2")
        and token.level == 0
        and token.map
        and (title := _plain_title(inline.content))
    ]


def split_chapters(markdown: str, fallback_title: str) -> list[Chapter]:
    """The chapters of `markdown`; an empty note has none."""
    if not markdown.strip():
        return []
    lines = _NEWLINE.split(markdown)
    headings = _headings(markdown)
    chapters = [heading for heading in headings if heading.level == 2]
    if not chapters:
        raw = headings[0].raw if headings else fallback_title
        return [Chapter(0, headings[0].title if headings else _plain_title(raw), markdown, raw_title=raw)]
    ends = [heading.start for heading in chapters[1:]] + [len(lines)]
    listed = [
        Chapter(index, heading.title, "\n".join(lines[heading.end : end]), raw_title=heading.raw)
        for index, (heading, end) in enumerate(zip(chapters[:MAX_CHAPTERS], ends, strict=False))
    ]
    if len(chapters) > MAX_CHAPTERS:
        listed[-1] = replace(listed[-1], unlisted="\n".join(lines[chapters[MAX_CHAPTERS].start :]))
    return listed


def note_chapters(markdown: str, title: str) -> list[Chapter]:
    """The chapters progress and quizzes work with; both must number a note the same way."""
    return split_chapters(markdown[:MAX_NOTE_CHARS], title)


def chapter_terms(chapter: Chapter, names: PointNames, task_id: str) -> list[str]:
    """Keys of the terms named in the chapter, in order of first appearance."""
    # The heading is part of the chapter: a term named there belongs to it.
    return list(dict.fromkeys(hit.key for hit in names.find(task_id, f"{chapter.title}\n{chapter.text}")))
