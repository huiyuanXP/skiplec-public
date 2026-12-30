r"""Keep formulas out of the model's hands during translation.

Formulas are replaced with placeholders before a block reaches the model and put back
verbatim afterwards. The recognizer mirrors ``protectMath`` in
``frontend/utils/noteMath.ts`` plus the read-mode rules for ``$...$``,
``$$...$$``, ``\(...\)``, ``\[...\]`` and bare ``\begin{...}...\end{...}``.
A ``$...$`` span with top-level CJK characters is a formula when its inner edges
are not whitespace and it is not a currency amount. Content with LaTeX structure
(``\\[a-zA-Z]|[_^{}]``) is not a currency amount, and Chinese content without that
structure is text when it contains Chinese punctuation, starts with a digit or is
followed by a letter or digit; inner text starting with Chinese punctuation and
having no LaTeX structure is text too. Code blocks, inline code, escaped ``\$``,
currency amounts and URLs are not formulas. An amount (``[0-9][0-9.,]*[kKmMbB]?``)
or a variable name opening with two capitals (``_*[A-Z]{2}[A-Z0-9_]+``) or with
an underscore before two capitals (``_*[A-Z][A-Z0-9]*_[A-Z]{2}[A-Z0-9_]*``)
followed by Chinese or ASCII punctuation stays a formula when the inner has no edge
whitespace and the closing ``$`` ends the text or table cell, or is followed by
whitespace, a closing bracket, punctuation or ``|$``; without those conditions the closing
``$`` opens the next formula and the span is text. The shared sample
``backend/tests/llm/note_formulas.json`` locks this rule set.
"""

from __future__ import annotations

import logging
import re
from collections import Counter
from dataclasses import dataclass

from app.llm.translation_errors import RejectedReplyError

logger = logging.getLogger(__name__)

FORMULA_PLACEHOLDER = re.compile(r"⟦F(\d+)⟧")
FORMULA_MASK = "\ue000"
CODE_MASK = "\ue002"
FORMULA_ERROR_MESSAGE = "Translation did not keep the formulas intact"
CURRENCY_AMOUNT = re.compile(r"\$(?:[ \t]*[0-9]|\.[0-9])")
CURRENCY_WITH_PUNCTUATION = re.compile(
    r"^(?:[0-9][0-9.,]*[kKmMbB]?|_*[A-Z]{2}[A-Z0-9_]+|_*[A-Z][A-Z0-9]*_[A-Z]{2}[A-Z0-9_]*)\s*[，。；：！？、,;:?]$"
)
FORMULA_FOLLOW_AFTER_PUNCTUATION = re.compile(r"[\s)）\]】,，.。;；:：!！?？、]|\|\$")

# Same rules as frontend noteMath.ts protectMath; URLs stay literal too.
# A URL in `\href{...}` follows `{`, so it stays inside the formula instead of being masked.
URL_CHARS = r"A-Za-z0-9\-._~:/?#@!$&'*+,;=%"
URL_PATTERN = r"(?:https?://|(?<![A-Za-z0-9])www\.)(?:[" + URL_CHARS + r"]|\([" + URL_CHARS + r"]*\))+"
CODE_SPAN = re.compile(
    r"```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]+`|(?<!\{)" + URL_PATTERN,
    re.IGNORECASE,
)
LINK_DESTINATION = r"\((?:[^()\n\\]|\\.|\((?:[^()\n\\]|\\.)*\))*\)"
# Images, link destinations, reference definitions, HTML comments and quoted tag attributes never
# render math. They are looked up only in text whose formulas are placeholders, because
# `$E[X](t)$` reads like a link.
UNRENDERED_SPAN = re.compile(
    CODE_SPAN.pattern
    + r"|!\[(?:[^\]\n\\]|\\.)*\]" + LINK_DESTINATION
    + r"|\]" + LINK_DESTINATION
    + r"|<!--[\s\S]*?-->"
    + r"|<[A-Za-z][A-Za-z0-9-]*\s[^<>\n]*=\s*[\"'][^<>\n]*>"
    + r"|^[ ]{0,3}\[(?!\^)[^\]\n]+\]:[^\n]*",
    re.IGNORECASE | re.MULTILINE,
)
DISPLAY_MATH = re.compile(r"(?<!\\)\$\$((?:(?!\n[ \t]*\n)[^\uE002])+?)\$\$")
BRACKET_DISPLAY_MATH = re.compile(r"(?<!\\)\\\[([^\uE000\uE002]*?)\\\]")
PAREN_INLINE_MATH = re.compile(r"(?<!\\)\\\(([^\uE000\uE002]*?)\\\)")
BARE_ENVIRONMENT = re.compile(r"\\begin\{([a-zA-Z*]+)\}[^\uE000\uE002]*?\\end\{\1\}")
QUOTE_PREFIX = re.compile(r"^[ \t]*(?:>[ \t]?)+")
INLINE_MATH_START = r"(?:(?<![\\$])|(?<=(?<!\\)\\\$))\$(?!\$)"
TABLE_CELL_INLINE_MATH = re.compile(INLINE_MATH_START + r"((?:\\.|[^\n$\\|\uE000-\uE003])+?)\$(?!\$)")
INLINE_MATH = re.compile(INLINE_MATH_START + r"((?:\\.|[^\n$\\\uE000-\uE003])+?)\$(?!\$)")
MULTILINE_INLINE_MATH = re.compile(
    INLINE_MATH_START + r"((?:(?!\n[ \t]*\n)(?:\\.|[^\n$\\\uE000-\uE003]|\n))+?)\$(?!\$)"
)
TABLE_DELIMITER_ROW = re.compile(r"^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$")
BLOCK_LINE_PREFIX = re.compile(r"^[ \t]*(?:(?:>[ \t]*)|(?:(?:[-*+]|[0-9]+[.)])[ \t]+))*$")
LATEX_STRUCTURE = re.compile(r"\\[a-zA-Z]|[_^{}]")
CJK_MATH_STRUCTURE = re.compile(r"\\[a-zA-Z]|[_^{}]|=")
CJK_PROSE_PUNCTUATION = frozenset("，。；：！？、")
LATEX_TEXT_COMMAND = re.compile(r"\\(?:text|textbf|textit|textrm|mathrm|mbox|operatorname)\{[^{}]*\}")
LATEX_COMMENT = re.compile(r"(?<!\\)%[^\n]*")
UNESCAPED_DOLLAR = re.compile(r"(?<!\\)\$")
QUOTE_CONTINUATION = re.compile(r"\n[ \t]*(?:>[ \t]?)+")
ADJACENT_PLACEHOLDERS = re.compile(r"(?=(⟦F\d+⟧⟦F\d+⟧))")


class FormulaError(RejectedReplyError):
    """Raised when a translation breaks the formula placeholders or adds formulas."""


@dataclass(frozen=True)
class Formula:
    """One formula span in the source Markdown, delimiters included."""

    start: int
    end: int
    text: str


@dataclass(frozen=True)
class ProtectedText:
    """A block with its formulas replaced by placeholders, ready for restore."""

    source: str
    text: str
    placeholders: tuple[str, ...]
    formulas: tuple[str, ...]
    source_spans: tuple[tuple[int, int], ...]
    block_placeholders: tuple[str, ...]

    def restore(self, reply: str) -> str:
        """Validate the model's reply and put the original formulas back."""
        for placeholder in self.placeholders:
            occurrences = reply.count(placeholder)
            if occurrences != 1:
                logger.warning(
                    "formula placeholder %s appears %d times; expected once",
                    placeholder,
                    occurrences,
                )
                raise FormulaError(FORMULA_ERROR_MESSAGE)
        # Two formulas glued together, such as `$x$$y$`, no longer parse as two.
        joined = set(ADJACENT_PLACEHOLDERS.findall(reply)) - set(ADJACENT_PLACEHOLDERS.findall(self.text))
        if joined:
            logger.warning("translation joined %d pairs of adjacent formulas", len(joined))
            raise FormulaError(FORMULA_ERROR_MESSAGE)
        moved = _unrendered_placeholders(reply) - _unrendered_placeholders(self.text)
        if moved:
            logger.warning("translation moved placeholders where Markdown does not render math: %s", sorted(moved))
            raise FormulaError(FORMULA_ERROR_MESSAGE)
        for placeholder in self.block_placeholders:
            self._check_block_placeholder(reply, placeholder)
        without_placeholders = reply
        for placeholder in self.placeholders:
            without_placeholders = without_placeholders.replace(placeholder, "", 1)
        reply_open = without_placeholders.count("⟦")
        reply_close = without_placeholders.count("⟧")
        source_open = self.source.count("⟦")
        source_close = self.source.count("⟧")
        if reply_open > source_open or reply_close > source_close:
            logger.warning(
                "translation has %d/%d placeholder-like brackets; the source has %d/%d",
                reply_open,
                reply_close,
                source_open,
                source_close,
            )
            raise FormulaError(FORMULA_ERROR_MESSAGE)
        reply_dollars = _count_literal_dollars(without_placeholders)
        source_dollars = _count_literal_dollars(self.source, self.source_spans)
        if reply_dollars > source_dollars:
            logger.warning(
                "translation has %d literal dollar signs; the source has %d",
                reply_dollars,
                source_dollars,
            )
            raise FormulaError(FORMULA_ERROR_MESSAGE)

        escaped = _escape_literal_dollars(reply)
        extra_formulas = find_formulas(escaped)
        if extra_formulas:
            logger.warning("translation added %d formulas", len(extra_formulas))
            raise FormulaError(FORMULA_ERROR_MESSAGE)
        restored = escaped
        for placeholder, formula in zip(self.placeholders, self.formulas, strict=True):
            restored = restored.replace(placeholder, formula, 1)
        found = Counter(formula.text for formula in find_formulas(restored))
        expected = Counter(self.formulas)
        if found != expected:
            logger.warning(
                "translation restored %d formulas; the source has %d",
                sum(found.values()),
                len(self.formulas),
            )
            raise FormulaError(FORMULA_ERROR_MESSAGE)
        return restored

    def _check_block_placeholder(self, reply: str, placeholder: str) -> None:
        position = reply.index(placeholder)
        line_start = reply.rfind("\n", 0, position) + 1
        if not BLOCK_LINE_PREFIX.fullmatch(reply[line_start:position]):
            logger.warning("formula placeholder %s is not at the start of its own line", placeholder)
            raise FormulaError(FORMULA_ERROR_MESSAGE)
        line_end = reply.find("\n", position + len(placeholder))
        suffix = reply[position + len(placeholder) :] if line_end == -1 else reply[position + len(placeholder) : line_end]
        if suffix.strip(" \t"):
            logger.warning("formula placeholder %s is not on its own line", placeholder)
            raise FormulaError(FORMULA_ERROR_MESSAGE)


def find_formulas(text: str) -> list[Formula]:
    """Return the formula spans of Markdown text, sorted by position."""
    chars = list(_mask_code_and_urls(text))
    spans: list[tuple[int, int]] = []

    def hold(start: int, end: int) -> None:
        spans.append((start, end))
        for index in range(start, end):
            chars[index] = FORMULA_MASK

    whole = "".join(chars)
    for match in DISPLAY_MATH.finditer(whole):
        if _display_value(match.group(1), match.start(), whole):
            hold(match.start(), match.end())

    whole = "".join(chars)
    for match in BRACKET_DISPLAY_MATH.finditer(whole):
        if _display_value(match.group(1), match.start(), whole):
            hold(match.start(), match.end())

    whole = "".join(chars)
    for match in PAREN_INLINE_MATH.finditer(whole):
        hold(match.start(), match.end())

    whole = "".join(chars)
    lines = whole.split("\n")
    flags = _find_table_rows(lines)
    offset = 0
    for line, table_row in zip(lines, flags, strict=True):
        segment = chars[offset : offset + len(line)]
        if table_row:
            _protect_inline_line(segment, offset, True, False, spans)
            _protect_inline_line(segment, offset, False, True, spans)
        else:
            _protect_inline_line(segment, offset, False, False, spans)
        chars[offset : offset + len(line)] = segment
        offset += len(line) + 1

    _protect_multiline_inline(chars, spans)

    whole = "".join(chars)
    for match in BARE_ENVIRONMENT.finditer(whole):
        if _display_value(match.group(0), match.start(), whole):
            hold(match.start(), match.end())

    return [Formula(start, end, text[start:end]) for start, end in sorted(spans)]


def protect(text: str) -> ProtectedText:
    """Replace each formula with a unique placeholder that the model should keep."""
    formulas = find_formulas(text)
    existing_numbers = [int(match.group(1)) for match in FORMULA_PLACEHOLDER.finditer(text)]
    start_number = max(existing_numbers, default=0) + 1
    placeholders = tuple(f"⟦F{start_number + index}⟧" for index in range(len(formulas)))
    parts: list[str] = []
    cursor = 0
    for formula, placeholder in zip(formulas, placeholders, strict=True):
        parts.append(text[cursor : formula.start])
        parts.append(placeholder)
        cursor = formula.end
    parts.append(text[cursor:])
    return ProtectedText(
        source=text,
        text="".join(parts),
        placeholders=placeholders,
        formulas=tuple(formula.text for formula in formulas),
        source_spans=tuple((formula.start, formula.end) for formula in formulas),
        block_placeholders=tuple(
            placeholder
            for formula, placeholder in zip(formulas, placeholders, strict=True)
            if _is_standalone_multiline_block(formula, text)
        ),
    )


def _is_standalone_multiline_block(formula: Formula, source: str) -> bool:
    if "\n" not in formula.text or not (formula.text.startswith("$$") or formula.text.startswith("\\[")):
        return False
    line_start = source.rfind("\n", 0, formula.start) + 1
    if not BLOCK_LINE_PREFIX.fullmatch(source[line_start : formula.start]):
        return False
    line_end = source.find("\n", formula.end)
    suffix = source[formula.end :] if line_end == -1 else source[formula.end : line_end]
    return not suffix.strip(" \t")


def _mask_code_and_urls(text: str) -> str:
    chars = list(text)
    for match in CODE_SPAN.finditer(text):
        for index in range(match.start(), match.end()):
            chars[index] = CODE_MASK
    return "".join(chars)


def _display_value(inner: str, offset: int, whole: str) -> str:
    without_quotes = inner
    opening_line = whole[whole.rfind("\n", 0, offset) + 1 : offset]
    if QUOTE_PREFIX.match(opening_line):
        without_quotes = QUOTE_CONTINUATION.sub("\n", inner)
    return UNESCAPED_DOLLAR.sub("", LATEX_COMMENT.sub("", without_quotes)).strip()


def _find_table_rows(lines: list[str]) -> list[bool]:
    flags = [False] * len(lines)
    block_start = 0
    for index in range(len(lines) + 1):
        if index < len(lines) and lines[index].strip():
            continue
        block = lines[block_start:index]
        if any("|" in line and TABLE_DELIMITER_ROW.match(line) for line in block):
            for position in range(block_start, index):
                if "|" in lines[position]:
                    flags[position] = True
        block_start = index + 1
    return flags


def _protect_inline_line(
    segment: list[str],
    base: int,
    table_row: bool,
    require_structure: bool,
    spans: list[tuple[int, int]],
) -> None:
    pattern = TABLE_CELL_INLINE_MATH if table_row else INLINE_MATH
    position = 0
    while True:
        current = "".join(segment)
        match = pattern.search(current, position)
        if match is None:
            return
        inner = match.group(1)
        after = current[match.end() : match.end() + 4]
        if table_row:
            # A cell ends at `|`; in prose `|` can open the next formula (`$10，$|x|$`).
            after = after.split("|", 1)[0]
        if _is_currency_amount(inner, after):
            position = match.start() + 1
            continue
        cooked = inner.replace("\\|", "|") if table_row else inner
        value = LATEX_COMMENT.sub("", cooked).strip()
        if not _is_renderable_latex(cooked, after) or (require_structure and not LATEX_STRUCTURE.search(value)):
            position = match.start() + 1
            continue
        spans.append((base + match.start(), base + match.end()))
        for index in range(match.start(), match.end()):
            segment[index] = FORMULA_MASK
        position = match.end()


def _protect_multiline_inline(chars: list[str], spans: list[tuple[int, int]]) -> None:
    position = 0
    while True:
        current = "".join(chars)
        match = MULTILINE_INLINE_MATH.search(current, position)
        if match is None:
            return
        inner = match.group(1)
        if "\n" not in inner:
            position = match.end()
            continue
        after = current[match.end() : match.end() + 4]
        if _is_currency_amount(inner, after):
            position = match.start() + 1
            continue
        if not _is_renderable_latex(inner, after):
            position = match.start() + 1
            continue
        spans.append((match.start(), match.end()))
        for index in range(match.start(), match.end()):
            chars[index] = FORMULA_MASK
        position = match.end()


def _is_currency_amount(inner: str, after: str) -> bool:
    if not inner:
        return False
    if LATEX_STRUCTURE.search(inner):
        return False
    coefficient = re.fullmatch(r"[0-9]+(?:\.[0-9]+)?([A-Za-z])", inner)
    if coefficient and coefficient.group(1) not in "kKmMbB":
        return False
    starts_with_number = bool(re.match(r"\s*[0-9]", inner))
    looks_like_prose = bool(re.search(r"[A-Za-z]{2}", inner)) and "=" not in inner
    ends_with_space = inner[-1].isspace()
    next_char = after[:1]
    if next_char.isascii() and next_char.isdigit():
        return starts_with_number or (ends_with_space and looks_like_prose)
    if next_char not in (" ", "\t"):
        return False
    spaced = after[1:].lstrip(" \t")
    return bool(
        ends_with_space
        and (starts_with_number or looks_like_prose)
        and spaced
        and spaced[0].isascii()
        and spaced[0].isdigit()
    )


def _is_renderable_latex(expr: str, after: str = "") -> bool:
    normalized = LATEX_COMMENT.sub("", expr).strip()
    if not normalized or not _has_balanced_braces(normalized):
        return False
    if CURRENCY_WITH_PUNCTUATION.fullmatch(normalized):
        no_edge_whitespace = not expr[0].isspace() and not expr[-1].isspace()
        if no_edge_whitespace and (not after or FORMULA_FOLLOW_AFTER_PUNCTUATION.match(after)):
            return True
        return False
    if normalized[0] in CJK_PROSE_PUNCTUATION and not LATEX_STRUCTURE.search(normalized):
        return False
    if _has_top_level_cjk(LATEX_TEXT_COMMAND.sub("", normalized)):
        if expr[0].isspace() or expr[-1].isspace():
            return False
        if CJK_MATH_STRUCTURE.search(normalized):
            return True
        first = normalized[0]
        if (first.isascii() and first.isdigit()) or any(char in CJK_PROSE_PUNCTUATION for char in normalized):
            return False
        return not (after[:1].isascii() and (after[:1].isalnum() or after[:1] == "_"))
    return True


def _has_balanced_braces(expr: str) -> bool:
    depth = 0
    index = 0
    while index < len(expr):
        char = expr[index]
        if char == "\\":
            index += 2
            continue
        if char == "{":
            depth += 1
        elif char == "}":
            depth -= 1
            if depth < 0:
                return False
        index += 1
    return depth == 0


def _has_top_level_cjk(expr: str) -> bool:
    depth = 0
    index = 0
    while index < len(expr):
        char = expr[index]
        if char == "\\":
            index += 2
            continue
        if char == "{":
            depth += 1
        elif char == "}":
            depth -= 1
        elif depth == 0 and "\u4e00" <= char <= "\u9fff":
            return True
        index += 1
    return False


def _masked_for_prose(text: str, blank_spans: tuple[tuple[int, int], ...] = ()) -> str:
    chars = list(_mask_code_and_urls(text))
    for start, end in blank_spans:
        for index in range(start, end):
            chars[index] = FORMULA_MASK
    return "".join(chars)


def _count_literal_dollars(text: str, blank_spans: tuple[tuple[int, int], ...] = ()) -> int:
    masked = _masked_for_prose(text, blank_spans)
    return sum(
        1 for index, char in enumerate(masked) if char == "$" and not CURRENCY_AMOUNT.match(masked, index)
    )


def _unrendered_placeholders(text: str) -> set[str]:
    spans = UNRENDERED_SPAN.findall(text)
    return {match.group(0) for span in spans for match in FORMULA_PLACEHOLDER.finditer(span)}


def _escape_literal_dollars(text: str) -> str:
    in_code = [False] * len(text)
    for match in UNRENDERED_SPAN.finditer(text):
        for index in range(match.start(), match.end()):
            in_code[index] = True
    parts: list[str] = []
    for index, char in enumerate(text):
        previous = text[index - 1] if index > 0 else ""
        if char == "$" and not in_code[index] and previous != "\\":
            parts.append("\\$")
        else:
            parts.append(char)
    return "".join(parts)
