"""The committed end-to-end paper samples match the current backend Markdown format."""

from __future__ import annotations

import json
from typing import Any

import pytest

from app.notes.export_routes import _extract_mineru_layout
from app.paper_reader.storage_service import build_markdown_from_mineru
from tests.paper_reader.mineru_paper_source import FIXTURE_PATH, build_fixture, serialize_fixture

REGENERATE = "cd backend && python -m tests.paper_reader.mineru_paper_source --write"


def _body_blocks(entry: dict[str, Any]) -> list[dict[str, Any]]:
    blocks: list[dict[str, Any]] = []
    pages = sorted(entry["layout"]["pages"], key=lambda page: page["pageIndex"])
    for page in pages:
        for block in page["blocks"]:
            text = " ".join(str(block.get("text") or "").split())
            if not text or block.get("type") in {"image", "table"}:
                continue
            blocks.append(block)
    return blocks


def test_fixture_matches_current_backend_output() -> None:
    generated = build_fixture()
    fixture_text = FIXTURE_PATH.read_text(encoding="utf-8") if FIXTURE_PATH.exists() else ""
    expected = json.loads(fixture_text) if fixture_text else None
    assert generated == expected, (
        "The MinerU paper source fixture does not match the current backend layout and Markdown output. "
        f"Regenerate it with: {REGENERATE}"
    )
    assert serialize_fixture(generated) == fixture_text, (
        "Rewrite the MinerU paper source fixture in its canonical one-entry-per-line JSON format with: "
        f"{REGENERATE}"
    )


def test_every_non_empty_body_block_is_one_markdown_line_in_order() -> None:
    fixture = json.loads(FIXTURE_PATH.read_text(encoding="utf-8"))
    for entry in fixture:
        title = entry["title"]
        lines = entry["markdown"].splitlines()
        assert lines[0] == f"# {title}", f"{entry['name']}: first line is the paper title"
        body_lines = [
            line
            for line in lines
            if line.strip() and not line.startswith("<!-- page ") and line != f"# {title}"
        ]
        expected_lines = [
            " ".join(str(block.get("text") or "").split())
            for block in _body_blocks(entry)
        ]
        assert len(body_lines) == len(expected_lines), (
            f"{entry['name']}: every non-empty non-image/table block occupies one line; "
            f"got {len(body_lines)} lines for {len(expected_lines)} blocks"
        )
        for index, (line, block) in enumerate(zip(body_lines, _body_blocks(entry), strict=True)):
            assert line == expected_lines[index], (
                f"{entry['name']} line {index}: expected block {block['id']} text "
                f"{expected_lines[index]!r}, got {line!r}"
            )


@pytest.mark.parametrize("entry", json.loads(FIXTURE_PATH.read_text(encoding="utf-8")), ids=lambda entry: entry["name"])
def test_fixture_layout_and_markdown_are_regenerated_from_payload(entry: dict[str, Any]) -> None:
    assert entry["layout"] == _extract_mineru_layout(entry["payload"]), (
        f"{entry['name']}: stored layout differs from _extract_mineru_layout; regenerate with: {REGENERATE}"
    )
    assert entry["markdown"] == build_markdown_from_mineru(entry["title"], entry["payload"]), (
        f"{entry['name']}: stored markdown differs from build_markdown_from_mineru; regenerate with: {REGENERATE}"
    )
