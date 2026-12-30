"""The heading outline of a Markdown note, with the anchor slug the reader uses for each heading.

`sec=` in the notes URL names a heading by the slug `headingAnchorSlug` (frontend/lib/headingAnchor.ts)
computes: the cleaned heading text lower-cased with whitespace joined by hyphens, plus the
occurrence index for repeated headings. The reader resolves a slug by matching letters and digits,
so this module only has to agree on those.
"""

from __future__ import annotations

import bisect
import re
import unicodedata
from collections.abc import Iterator
from dataclasses import dataclass

from markdown_it import MarkdownIt
from markdown_it.parser_inline import RuleFuncInlineType
from markdown_it.rules_inline import StateInline, emphasis, strikethrough
from markdown_it.token import Token
from mdit_py_plugins.dollarmath import dollarmath_plugin

_HEADING = re.compile(r"^(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$")
_FENCE = re.compile(r"^[ \t]{0,3}(`{3,}|~{3,})")
_IMAGE_OR_LINK = re.compile(r"!?\[([^\]]*)\]\([^)]*\)")
_HTML_TAG = re.compile(r"<[^>]+>")
_EMPHASIS = re.compile(r"(\*{1,3}|~~|`)")
_UNDERSCORE_EMPHASIS = re.compile(r"(?<!\w)_+|_+(?!\w)")
_INLINE_LITERAL = re.compile(r"\\\(.*?\\\)|\\\[.*?\\\]|(?<!=)==(?!=)", re.DOTALL)
_TAG_NAME = re.compile(r"<(/?)([\w-]+)\b")
# The reader's marked-cjk-friendly 0.1.2 includes full-width forms and supplementary ideographs.
_CJK = re.compile(
    r"[\u1100-\u11ff\u20a9\u2329-\u232a\u2630-\u2637\u268a-\u268f\u2e80-\u2e99\u2e9b-\u2ef3\u2f00-\u2fd5"
    r"\u2ff0-\u303e\u3041-\u3096\u3099-\u30ff\u3105-\u312f\u3131-\u318e\u3190-\u31e5\u31ef-\u321e"
    r"\u3220-\u3247\u3250-\ua48c\ua490-\ua4c6\ua960-\ua97c\uac00-\ud7a3\ud7b0-\ud7c6\ud7cb-\ud7fb"
    r"\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe52\ufe54-\ufe66\ufe68-\ufe6b\uff01-\uffbe\uffc2-\uffc7"
    r"\uffca-\uffcf\uffd2-\uffd7\uffda-\uffdc\uffe0-\uffe6\uffe8-\uffee\U00016fe0-\U00016fe4"
    r"\U00016ff0-\U00016ff6\U00017000-\U00018cda\U00018cff-\U00018d20\U00018d80-\U00018df2"
    r"\U00018e00-\U00019191\U000191a0-\U000191d2\U0001aff0-\U0001aff3\U0001aff5-\U0001affb"
    r"\U0001affd-\U0001affe\U0001b000-\U0001b128\U0001b132\U0001b150-\U0001b152\U0001b155"
    r"\U0001b164-\U0001b168\U0001b170-\U0001b2fb\U0001d300-\U0001d356\U0001d360-\U0001d376\U0001f1ae"
    r"\U0001f200\U0001f202\U0001f210-\U0001f219\U0001f21b-\U0001f22e\U0001f230-\U0001f231\U0001f237"
    r"\U0001f23b\U0001f240-\U0001f248\U0001f260-\U0001f265\U0001f7da\U00020000-\U0003fffd]"
)


def _inline_literal(state: StateInline, silent: bool) -> bool:
    # Bracketed math can contain stars that would otherwise pair as emphasis.
    match = _INLINE_LITERAL.match(state.src, state.pos, state.posMax)
    if not match:
        return False
    if not silent:
        state.push("literal", "", 0).content = match[0]
    state.pos = match.end()
    return True


def _cjk_flanking(tokenize: RuleFuncInlineType) -> RuleFuncInlineType:
    def rule(state: StateInline, silent: bool) -> bool:
        start, first = state.pos, len(state.delimiters)
        if not tokenize(state, silent):
            return False
        before = state.src[start - 1] if start else " "
        after = state.src[state.pos] if state.pos < state.posMax else " "
        # Marked tests a single UTF-16 unit for word-internal underscores. Its CJK extension
        # recovers the base character for opening punctuation, including variation sequences.
        base = state.src[start - 2] if start >= 2 and "\ufe00" <= before <= "\ufe0e" else before
        adjacent = _CJK.match(before) or _CJK.match(after)
        if adjacent or _CJK.match(base) or "\U000e0100" <= before <= "\U000e01ef":
            word = ord(before) <= 0xFFFF and before.isalnum()
            in_word = state.src[start] == "_" and word and unicodedata.category(after)[0] not in "PS"
            for delimiter in state.delimiters[first:]:
                delimiter.open = not after.isspace() and not in_word
                if adjacent:
                    delimiter.close = True
        return True

    return rule


_MARKDOWN = MarkdownIt("commonmark", {"strikethrough_single_tilde": True}).enable(["table", "strikethrough"])
_MARKDOWN.use(dollarmath_plugin, double_inline=True)
_MARKDOWN.inline.ruler.before("escape", "literal", _inline_literal)
_MARKDOWN.inline.ruler.at("emphasis", _cjk_flanking(emphasis.tokenize))
_MARKDOWN.inline.ruler.at("strikethrough", _cjk_flanking(strikethrough.tokenize))


def _inline_text(tokens: list[Token]) -> str:
    parts: list[str] = []
    tags: dict[str, list[int]] = {}
    highlight: int | None = None
    for token in tokens:
        value = token.content
        if token.type in ("softbreak", "hardbreak"):
            value = "\n"
        elif token.type.startswith("math_inline"):
            value = token.markup + value + token.markup
        elif token.type == "literal" and value == "==":
            if highlight is None:
                highlight = len(parts)
            else:
                parts[highlight] = value = ""
                highlight = None
        elif token.type == "html_inline" and (tag := _TAG_NAME.match(value)):
            name = tag[2].lower()
            if name == "br":
                value = "\n"
            elif not tag[1]:
                tags.setdefault(name, []).append(len(parts))
            elif tags.get(name):
                parts[tags[name].pop()] = value = ""
        parts.append(value)
    return "".join(parts)


@dataclass(frozen=True)
class VisibleBlock:
    text: str
    # Zero-based line of the block in the original Markdown.
    line: int
    heading: int
    literal: bool
    table: int | None


def visible_blocks(markdown: str) -> Iterator[VisibleBlock]:
    heading = 0
    table: int | None = None
    previous_type = ""
    for token in _MARKDOWN.parse(markdown):
        if token.type == "heading_open":
            heading = int(token.tag[1:])
        elif token.type == "table_open":
            table = token.map[0] if token.map else None
        elif token.type == "table_close":
            table = None
        if token.map is None or not token.content:
            previous_type = token.type
            continue
        if token.type == "inline":
            value = _inline_text(token.children or [])
        elif token.type.startswith("math_block"):
            value = token.markup + token.content + token.markup
        else:
            value = token.content
        literal = token.type in ("fence", "code_block") or token.type.startswith("math_block")
        level = heading if previous_type == "heading_open" else 0
        yield VisibleBlock(value, token.map[0], level, literal, table)
        previous_type = token.type


def visible_text(markdown: str) -> tuple[str, list[int], list[int]]:
    """Visible blocks and their starts in the joined text and the original Markdown."""
    lines = [0, *(match.end() for match in re.finditer(r"\r\n?|\n", markdown))]
    blocks: list[str] = []
    starts: list[int] = []
    sources: list[int] = []
    offset = 0
    for block in visible_blocks(markdown):
        starts.append(offset)
        sources.append(lines[block.line])
        blocks.append(block.text)
        offset += len(block.text) + 1
    # find_terms folds whitespace, so a newline would let phrases span unrelated blocks.
    return "\ufffc".join(blocks), starts, sources


@dataclass(frozen=True)
class Heading:
    id: str
    title: str
    level: int
    # Offset of the heading line in the note text.
    start: int
    parent_id: str | None


def _plain(text: str) -> str:
    text = _IMAGE_OR_LINK.sub(r"\1", text)
    text = _HTML_TAG.sub("", text)
    text = _EMPHASIS.sub("", text)
    text = _UNDERSCORE_EMPHASIS.sub("", text)
    return " ".join(text.split())


def _key(text: str) -> str:
    """Letters and digits only, as the reader compares headings."""
    folded = unicodedata.normalize("NFKC", text).lower()
    return "".join(char for char in folded if unicodedata.category(char)[0] in "LN")


def parse_headings(markdown: str) -> list[Heading]:
    """Every ATX heading outside fenced code, in document order, with its parent by level."""
    headings: list[Heading] = []
    seen: dict[str, int] = {}
    stack: list[Heading] = []
    fence: str | None = None
    offset = 0
    for line in markdown.splitlines(keepends=True):
        stripped = line.rstrip("\r\n")
        start, offset = offset, offset + len(line)
        marker = _FENCE.match(stripped)
        if marker:
            char = marker.group(1)[0]
            if fence is None:
                fence = char
            elif fence == char:
                fence = None
            continue
        if fence is not None:
            continue
        match = _HEADING.match(stripped)
        if not match:
            continue
        title = _plain(match.group(2))
        key = _key(title)
        if not key:
            continue
        level = len(match.group(1))
        occurrence = seen.get(key, 0)
        seen[key] = occurrence + 1
        slug = title.lower().replace(" ", "-")
        slug = slug if occurrence == 0 else f"{slug}-{occurrence}"
        while stack and stack[-1].level >= level:
            stack.pop()
        heading = Heading(slug, title, level, start, stack[-1].id if stack else None)
        stack.append(heading)
        headings.append(heading)
    return headings


def section_at(headings: list[Heading], position: int) -> Heading | None:
    """The heading whose section contains `position`; None before the first heading."""
    index = bisect.bisect_right([heading.start for heading in headings], position) - 1
    return headings[index] if index >= 0 else None
