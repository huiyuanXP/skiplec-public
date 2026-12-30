"""Chapter split: the H2 sections of a Markdown note, as the reader's headings see them."""

import json
from pathlib import Path

import pytest

from app.learning.chapters import MAX_CHAPTERS, MAX_TITLE_CHARS, split_chapters

# The note editor and the reader are held to the same cases (ChapterEnds.test.ts).
HEADING_CASES = json.loads((Path(__file__).parent / "chapter_heading_cases.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize("case", HEADING_CASES, ids=[case["name"] for case in HEADING_CASES])
def test_chapters_start_at_the_headings_the_editor_and_reader_render(case):
    chapters = split_chapters(case["markdown"], "Fallback")

    if case["chapters"]:
        assert [c.title for c in chapters] == case["chapters"]
    else:
        assert [c.text for c in chapters] == [case["markdown"]]


def test_an_underlined_heading_and_its_underline_are_no_part_of_a_chapter():
    note = "Lecture\n===\n\nintro\n\nFirst\n---\nalpha\n\nSecond\nhalf\n---\n\nbeta"

    chapters = split_chapters(note, "x")

    assert [(c.title, c.text) for c in chapters] == [("First", "alpha\n"), ("Second half", "\nbeta")]


@pytest.mark.parametrize("title", ["Lecture\n===", "  # Lecture"])
def test_a_note_without_h2_takes_an_underlined_or_indented_h1(title):
    assert [c.title for c in split_chapters(f"{title}\n\ntext", "Fallback")] == ["Lecture"]


def test_h2_headings_start_chapters_and_the_intro_belongs_to_none():
    note = "# Title\n\nIntro text.\n\n## One\nalpha\n\n### Sub\nbeta\n\n## Two\ngamma\n"

    chapters = split_chapters(note, "Fallback")

    assert [(c.index, c.title) for c in chapters] == [(0, "One"), (1, "Two")]
    assert "alpha" in chapters[0].text and "beta" in chapters[0].text
    assert "gamma" not in chapters[0].text
    assert "Intro text." not in chapters[0].text and "Intro text." not in chapters[1].text


def test_a_note_without_h2_is_one_chapter_titled_by_its_h1_or_the_fallback():
    assert [(c.index, c.title) for c in split_chapters("# Lecture\n\ntext", "Fallback")] == [(0, "Lecture")]
    assert [(c.index, c.title) for c in split_chapters("plain text", "Fallback")] == [(0, "Fallback")]
    assert "plain text" in split_chapters("plain text", "Fallback")[0].text


def test_headings_inside_code_fences_are_not_chapters():
    note = "## Real\n```python\n## not a heading\n```\n~~~\n## nor this\n~~~\n## Next\n"

    assert [c.title for c in split_chapters(note, "x")] == ["Real", "Next"]


def test_titles_lose_markdown_markup_and_closing_hashes():
    note = "## **Bold** and `code` [link](http://x.y) ##\n## $x^2$ *intro*\n"

    assert [c.title for c in split_chapters(note, "x")] == ["Bold and code link", "$x^2$ intro"]


def test_titles_keep_literal_operators_and_code_identifiers() -> None:
    note = "## **`__init__`** and $x_i * y$\n## `a_b`\n## `ab`\n## a_b * c\n## \\(x_i * y\\)"
    assert [c.title for c in split_chapters(note, "x")] == [
        "__init__ and $x_i * y$", "a_b", "ab", "a_b * c", r"\(x_i * y\)",
    ]


def test_an_empty_note_has_no_chapters():
    assert split_chapters("", "Fallback") == []
    assert split_chapters("   \n\n", "Fallback") == []


def test_chapters_stop_at_the_maximum():
    note = "\n".join(f"## C{n}\ntext" for n in range(MAX_CHAPTERS + 5))

    chapters = split_chapters(note, "x")

    assert len(chapters) == MAX_CHAPTERS
    assert chapters[-1].index == MAX_CHAPTERS - 1


def test_the_last_listed_chapter_holds_the_text_of_chapters_past_the_maximum():
    note = "\n".join(f"## C{n}\ntext {n}" for n in range(MAX_CHAPTERS + 3))

    chapters = split_chapters(note, "x")

    unlisted = "\n".join(f"## C{n}\ntext {n}" for n in range(MAX_CHAPTERS, MAX_CHAPTERS + 3))
    assert chapters[-1].unlisted == unlisted
    assert [chapter.unlisted for chapter in chapters[:-1]] == [""] * (MAX_CHAPTERS - 1)


def test_the_last_chapter_has_no_unlisted_text_at_the_maximum():
    note = "\n".join(f"## C{n}\ntext {n}" for n in range(MAX_CHAPTERS))

    chapters = split_chapters(note, "x")

    assert [chapter.unlisted for chapter in chapters] == [""] * MAX_CHAPTERS


def test_windows_line_endings_split_the_same_way():
    assert [c.title for c in split_chapters("## A\r\nx\r\n## B\r\ny\r\n", "x")] == ["A", "B"]


def test_a_note_without_chapters_takes_its_title_from_the_fallback_within_the_title_limit():
    chapters = split_chapters("plain text", "T" * (MAX_TITLE_CHARS + 50))

    assert [len(c.title) for c in chapters] == [MAX_TITLE_CHARS]
