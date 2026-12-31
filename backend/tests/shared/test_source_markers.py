"""Trailing `*` handling for source markers."""

import pytest

from app.shared.source_markers import strip_marker_closers


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("结论 *slides-[be1eb014_004]*", "结论 *slides-[be1eb014_004]"),
        ("结论 *slides-[be1eb014_004]*。后文", "结论 *slides-[be1eb014_004]。后文"),
        ("结论 *slides-[be1eb014_004]*后文", "结论 *slides-[be1eb014_004]后文"),
        ("*frames-[12:30]*", "*frames-[12:30]"),
        ("*ref-[abc123:page_7]*。", "*ref-[abc123:page_7]。"),
        ("*slides-[a]*slides-[b]", "*slides-[a]*slides-[b]"),
        ("*slides-[a]**slides-[b]*", "*slides-[a]*slides-[b]"),
        ("*slides-[a]**加粗**", "*slides-[a]**加粗**"),
        ("*slides-[a]***加粗**", "*slides-[a]**加粗**"),
    ],
)
def test_strip_marker_closers_keeps_next_marker_and_bold_runs(text, expected):
    result = strip_marker_closers(text)
    assert result == expected
    assert strip_marker_closers(result) == result
