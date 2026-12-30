"""Translation units in PaperReader DOM order, before the translation cache normalizes spaces."""

import re
from collections.abc import Iterable
from dataclasses import dataclass, field
from html.parser import HTMLParser
from typing import Any

from app.notes.export_routes import _escape_markdown_dollars

from .annotation_locator import JS_WHITESPACE

_SPACES = re.compile(f"[{JS_WHITESPACE}]+")


@dataclass
class _Cell:
    chunks: list[str] = field(default_factory=list)
    last_formula: bool = False

    def append(self, text: str, *, formula: bool) -> None:
        if formula:
            text = text.strip(JS_WHITESPACE)
            if not text:
                return
            text = f"${text}$"
        else:
            text = _SPACES.sub(" ", _escape_markdown_dollars(text))
        if self.chunks:
            last = self.chunks[-1][-1]
            if (formula and (self.last_formula or "0" <= last <= "9")) or (
                self.last_formula and "0" <= text[0] <= "9"
            ):
                self.chunks.append(" ")
        self.chunks.append(text)
        self.last_formula = formula


class _Table(HTMLParser):
    """Each tr counts descendant cells in document order, including empty and spanning cells."""

    def __init__(self) -> None:
        super().__init__()
        self.rows: list[list[_Cell]] = []
        self.row: list[_Cell] | None = None
        self.cell: _Cell | None = None
        self.parents: list[tuple[list[_Cell] | None, _Cell | None]] = []
        self.equation: list[str] = []
        self.equation_depth = 0

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag == "table":
            self.parents.append((self.row, self.cell))
            self.row = self.cell = None
        elif tag == "tr":
            self.row = []
            self.rows.append(self.row)
            self.cell = None
        elif tag in ("th", "td") and self.parents:
            if self.row is None:
                self.row = []
                self.rows.append(self.row)
            self.cell = _Cell()
            self.row.append(self.cell)
            for row, _ in self.parents:
                if row is not None:
                    row.append(self.cell)
        elif tag == "eq":
            self.equation_depth += 1

    def handle_endtag(self, tag: str) -> None:
        if tag == "table" and self.parents:
            self.row, self.cell = self.parents.pop()
        elif tag in ("tr", "thead", "tbody", "tfoot"):
            self.row = self.cell = None
        elif tag in ("td", "th"):
            self.cell = None
        elif tag == "eq" and self.equation_depth:
            self.equation_depth -= 1
            if self.equation_depth == 0:
                self._append("".join(self.equation), formula=True)
                self.equation.clear()

    def handle_data(self, data: str) -> None:
        if self.equation_depth:
            self.equation.append(data)
        elif data:
            self._append(data, formula=False)

    def _append(self, text: str, *, formula: bool) -> None:
        if self.cell:
            self.cell.append(text, formula=formula)
        for _, parent in self.parents:
            if parent:
                parent.append(text, formula=formula)


def translation_sources(layout: dict[str, Any], block_ids: Iterable[str]) -> dict[str, str]:
    wanted = set(block_ids)
    tables = {key.rpartition(":cell:")[0] for key in wanted if ":cell:" in key}
    sources: dict[str, str] = {}
    for page in layout["pages"]:
        for block in page["blocks"]:
            key = block["id"]
            if block["type"] != "table":
                if key in wanted:
                    markdown = block.get("markdown")
                    sources.setdefault(key, markdown if markdown is not None else block["text"])
            elif key in tables and block.get("html"):
                table = _Table()
                table.feed(block["html"].replace("\r\n", "\n").replace("\r", "\n"))
                table.close()
                for i, row in enumerate(table.rows):
                    for j, cell in enumerate(row):
                        cell_id = f"{key}:cell:{i}:{j}"
                        if cell_id in wanted:
                            text = "".join(cell.chunks).strip(" ")
                            if text:
                                sources.setdefault(cell_id, text)
    return sources
