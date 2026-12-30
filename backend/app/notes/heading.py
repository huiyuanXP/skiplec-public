"""Plain text for the note list, independent of the filename-based title."""

from itertools import pairwise
from typing import Any

from markdown_it import MarkdownIt
from markdown_it.token import Token
from mdit_py_plugins.dollarmath import dollarmath_plugin
from mdit_py_plugins.front_matter import front_matter_plugin

# Parse inline markup only for the selected heading, even on long lecture notes.
_MARKDOWN = MarkdownIt("commonmark").enable("strikethrough").disable("inline")
_MARKDOWN.use(front_matter_plugin).use(dollarmath_plugin, double_inline=True)


def _plain_text(tokens: list[Token]) -> str:
    # Image alt text can itself contain inline markup.
    return "".join(
        _plain_text(token.children) if token.children else token.content
        for token in tokens
        if token.type != "html_inline"
    )


def extract_heading(markdown: str) -> str:
    """Return the first top-level ATX H1 as a single line, or the cached absence marker."""
    if "#" not in markdown:
        return ""
    env: dict[str, Any] = {}
    blocks = _MARKDOWN.parse(markdown.removeprefix("\ufeff"), env)
    for block, inline in pairwise(blocks):
        if block.type == "heading_open" and block.level == 0 and block.markup == "#":
            tokens = _MARKDOWN.inline.parse(inline.content, _MARKDOWN, env, [])
            title = _plain_text(tokens)
            if title.strip():
                return " ".join(title.split())[:200]
    return ""
