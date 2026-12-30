"""Shared `Content-Disposition` builder: sanitizing, byte budget and ASCII fallback."""

from __future__ import annotations

from urllib.parse import unquote

import pytest

from app.shared.content_disposition import content_disposition


def _filename_star(header: str) -> str:
    return unquote(header.split("filename*=UTF-8''", 1)[1])


@pytest.mark.parametrize(
    ("file_name", "fallback", "disposition", "expected_disposition", "expected_name", "expected_ascii"),
    [
        ("量子笔记.md", "fallback", "attachment", "attachment", "量子笔记.md", "fallback.md"),
        (
            'My "quoted" report.pdf',
            "fallback",
            "attachment",
            "attachment",
            "My _quoted_ report.pdf",
            "My _quoted_ report.pdf",
        ),
        ("a/b\\c.txt", "fallback", "attachment", "attachment", "a_b_c.txt", "a_b_c.txt"),
        ("家👨‍👩‍👧‍👦.png", "fallback", "inline", "inline", "家👨‍👩‍👧‍👦.png", "fallback.png"),
        ("量子　笔记.md", "fallback", "attachment", "attachment", "量子 笔记.md", "fallback.md"),
        ("line1\r\nline2.md", "fallback", "attachment", "attachment", "line1__line2.md", "line1__line2.md"),
        ("量" * 300 + ".html", "fallback", "attachment", "attachment", "量" * 78 + ".html", "fallback.html"),
        ("//**..??.md", "fallback", "attachment", "attachment", "fallback.md", "fallback.md"),
        ("   .pdf", "fallback", "attachment", "attachment", "fallback.pdf", "fallback.pdf"),
        (".md", "fallback", "attachment", "attachment", "fallback.md", "fallback.md"),
        ("", "fallback", "attachment", "attachment", "fallback", "fallback"),
        ("\ud800x.md", "fallback", "attachment", "attachment", "_x.md", "_x.md"),
    ],
)
def test_content_disposition_sanitizes_and_encodes(
    file_name, fallback, disposition, expected_disposition, expected_name, expected_ascii
):
    header = content_disposition(file_name, fallback=fallback, disposition=disposition)

    header.encode("latin-1")
    assert header.startswith(f'{expected_disposition}; filename="{expected_ascii}"; filename*=UTF-8\'\'')
    assert _filename_star(header) == expected_name
    assert len(expected_name.encode("utf-8")) <= 240
