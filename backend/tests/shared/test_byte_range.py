"""Unit tests for shared HTTP byte-range parsing."""

from __future__ import annotations

import pytest

from app.shared.byte_range import parse_byte_range


@pytest.mark.parametrize(
    ("header", "size", "expected"),
    [
        pytest.param("bytes=0-0", 10, (0, 0), id="single-byte"),
        pytest.param("bytes=5-", 10, (5, 9), id="open-ended"),
        pytest.param("bytes=8-99", 10, (8, 9), id="clamped-end"),
        pytest.param("bytes=-500", 1000, (500, 999), id="suffix-range"),
        pytest.param("bytes=-500", 100, (0, 99), id="suffix-larger-than-file"),
        pytest.param("bytes=500-", 1000, (500, 999), id="open-range-later"),
        pytest.param("bytes=500-", 100, None, id="start-past-end"),
        pytest.param("bytes=0-1,3-4", 100, None, id="multi-range"),
        pytest.param("bytes=5-2", 100, None, id="reversed-range"),
        pytest.param("bytes=-0", 100, None, id="zero-suffix"),
        pytest.param("bytes=abc-def", 100, None, id="malformed-digits"),
        pytest.param("bytes=1-2-3", 100, None, id="extra-dash"),
        pytest.param("items=0-1", 100, None, id="wrong-unit"),
        pytest.param("bytes=", 100, None, id="empty-range"),
        pytest.param("bytes=0-", 0, None, id="empty-file"),
        pytest.param("bytes=0-0", 0, None, id="empty-file-single-byte"),
        pytest.param(None, 10, None, id="missing-header"),
    ],
)
def test_parse_byte_range(header, size, expected):
    assert parse_byte_range(header, size) == expected
