"""Tests for task identifier format consistency.

Regression tests for the mixed-task issue where frontend and backend
generated different task_folder formats, causing S3 path mismatches
and coordination failures in mixed (slides + recording) tasks.

See: docs/mixed-task-issue-diagnosis-2026-02-14.md
"""

import re
from datetime import datetime
from unittest.mock import patch

import pytest

from app.document_parsing.helpers import create_task_identifier
from app.document_parsing.upload_routes import _validate_task_folder

# The canonical format: YY-MM-DD-HH-MM-XXXXXX (date + time + 6 hex chars)
TASK_ID_PATTERN = re.compile(r"^\d{2}-\d{2}-\d{2}-\d{2}-\d{2}-[0-9a-f]{6}$")


class TestCreateTaskIdentifier:
    """Tests for create_task_identifier() format."""

    def test_format_matches_date_time_plus_hex(self):
        result = create_task_identifier()
        assert TASK_ID_PATTERN.match(result), f"Expected format YY-MM-DD-HH-MM-XXXXXX, got: {result}"

    def test_date_time_part_matches_now(self):
        result = create_task_identifier()
        date_time_part = result[:14]  # YY-MM-DD-HH-MM
        expected = datetime.now().strftime("%y-%m-%d-%H-%M")
        assert date_time_part == expected, f"Date-time part mismatch: got {date_time_part}, expected {expected}"

    def test_random_part_is_6_hex_chars(self):
        result = create_task_identifier()
        random_part = result[15:]  # after YY-MM-DD-HH-MM-
        assert len(random_part) == 6
        assert all(c in "0123456789abcdef" for c in random_part)

    def test_uniqueness_across_calls(self):
        results = {create_task_identifier() for _ in range(50)}
        assert len(results) == 50, (
            f"Expected 50 unique identifiers, got {len(results)} (possible collision in random suffix)"
        )

    def test_total_length(self):
        result = create_task_identifier()
        # YY-MM-DD-HH-MM-XXXXXX = 2+1+2+1+2+1+2+1+2+1+6 = 21 chars
        assert len(result) == 21, f"Expected length 21, got {len(result)}: {result}"

    def test_no_uppercase_in_hex(self):
        """Hex part should be lowercase to avoid case-sensitivity issues on S3."""
        for _ in range(20):
            result = create_task_identifier()
            random_part = result[15:]
            assert random_part == random_part.lower()

    @patch("app.document_parsing.helpers.datetime")
    def test_specific_date_time(self, mock_datetime):
        mock_datetime.now.return_value = datetime(2026, 2, 14, 12, 30, 0)
        mock_datetime.side_effect = lambda *a, **kw: datetime(*a, **kw)
        result = create_task_identifier()
        assert result.startswith("26-02-14-12-30-")


class TestValidateTaskFolder:
    """Tests for _validate_task_folder() accepting the new format."""

    def test_accepts_new_format(self):
        result = _validate_task_folder("26-02-14-15-30-a3b7f2", "testuser", "clerk_testuser")
        assert result == "26-02-14-15-30-a3b7f2"

    def test_accepts_generated_identifier(self):
        task_id = create_task_identifier()
        result = _validate_task_folder(task_id, "testuser", "clerk_testuser")
        assert result == task_id

    def test_rejects_path_traversal(self):
        with pytest.raises(Exception):
            _validate_task_folder("../etc/passwd", "testuser", "clerk_testuser")

    def test_rejects_slashes(self):
        with pytest.raises(Exception):
            _validate_task_folder("26-02-14-15-30/a3b7f2", "testuser", "clerk_testuser")

    def test_rejects_backslash(self):
        with pytest.raises(Exception):
            _validate_task_folder("26-02-14-15-30\\a3b7f2", "testuser", "clerk_testuser")

    def test_accepts_none(self):
        result = _validate_task_folder(None, "testuser", "clerk_testuser")
        assert result is None

    def test_rejects_special_characters(self):
        with pytest.raises(Exception):
            _validate_task_folder("26-02-14-15-30-a3b7f2; rm -rf /", "testuser", "clerk_testuser")


class TestFormatConsistency:
    """Verify frontend and backend formats match the same spec.

    The canonical regex here mirrors what the frontend createTaskFolder()
    should produce. If these tests pass for the backend, and the frontend
    test (noteCreationFlows.test.ts) passes the same regex, both sides
    are guaranteed consistent.
    """

    def test_backend_output_matches_canonical_regex(self):
        for _ in range(20):
            result = create_task_identifier()
            assert TASK_ID_PATTERN.match(result), f"Backend identifier {result} doesn't match canonical pattern"

    def test_old_frontend_format_rejected_by_canonical(self):
        """Old frontend format (with seconds/ms/random) should NOT match."""
        old_format = "26-02-14-18-06-18-044-8e74"
        assert not TASK_ID_PATTERN.match(old_format), "Old frontend format should not match the new canonical pattern"

    def test_old_backend_format_rejected_by_canonical(self):
        """Old backend format (YY-MM-DD-XXXXXX without time) should NOT match."""
        old_format = "26-02-14-a3b7f2"
        assert not TASK_ID_PATTERN.match(old_format), (
            "Old backend format (no HH-MM) should not match the new canonical pattern"
        )
