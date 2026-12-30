"""Heading outline and slugs: the same `sec=` ids the reader's headingAnchorSlug produces."""

import json
from pathlib import Path

import pytest

from app.knowledge_map.outline import parse_headings, section_at, visible_text

VISIBLE_TEXT_CASES = json.loads((Path(__file__).parent / "fixtures/visible_text.json").read_text(encoding="utf-8"))

NOTE = """# Operating systems

Intro text.

## Memory management

### Page tables

Text.

## Memory management

```
# not a heading
```

## **Scheduling** and `locks`
"""


@pytest.mark.parametrize("case", VISIBLE_TEXT_CASES, ids=lambda case: case["markdown"])
def test_visible_text_matches_reader(case):
    assert visible_text(case["markdown"])[0] == case["text"]


def test_headings_carry_slugs_levels_and_parents():
    headings = parse_headings(NOTE)

    assert [(h.id, h.level, h.parent_id) for h in headings] == [
        ("operating-systems", 1, None),
        ("memory-management", 2, "operating-systems"),
        ("page-tables", 3, "memory-management"),
        ("memory-management-1", 2, "operating-systems"),
        ("scheduling-and-locks", 2, "operating-systems"),
    ]


def test_repeated_headings_get_the_occurrence_suffix_the_reader_uses():
    headings = parse_headings("## Intro\n\n## Intro\n\n## Intro\n")

    assert [h.id for h in headings] == ["intro", "intro-1", "intro-2"]


def test_headings_inside_fenced_code_are_ignored():
    assert [h.title for h in parse_headings("```\n# code\n```\n\n~~~\n## also code\n~~~\n# real\n")] == ["real"]


def test_markup_links_and_images_are_reduced_to_text():
    headings = parse_headings("## [Linked *title*](http://x) ![alt](a.png) <b>bold</b>\n")

    assert headings[0].title == "Linked title alt bold"
    assert headings[0].id == "linked-title-alt-bold"


def test_cjk_headings_keep_their_text_as_the_slug():
    headings = parse_headings("## 内存管理\n\n正文\n")

    assert headings[0].id == "内存管理"


def test_a_heading_without_letters_or_digits_is_skipped():
    assert parse_headings("## ***\n\n## ---\n") == []


def test_section_at_returns_the_heading_that_owns_the_position():
    headings = parse_headings(NOTE)
    inside_page_tables = NOTE.index("Text.")

    assert section_at(headings, inside_page_tables).id == "page-tables"
    assert section_at(headings, 0).id == "operating-systems"
    assert section_at(parse_headings("text\n\n## A\n"), 1) is None
