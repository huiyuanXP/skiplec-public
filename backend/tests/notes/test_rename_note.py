"""Tests for note rename functionality: API endpoint + helper functions."""

import os
from io import BytesIO
from unittest.mock import MagicMock, patch

import pytest
from botocore.exceptions import ClientError

from app.notes.note_helpers import (
    _sanitize_note_filename,
    _update_markdown_title,
)


class TestSanitizeNoteFilename:
    """Tests for _sanitize_note_filename helper: the file stem equals the H1 title."""

    def test_basic_title_keeps_spaces(self):
        assert _sanitize_note_filename("My Note") == "My Note.md"

    def test_strips_whitespace(self):
        assert _sanitize_note_filename("  padded  ") == "padded.md"

    def test_keeps_title_punctuation(self):
        title = "EX1002-L3-集成学习·Bagging·随机森林·Boosting (线性模型) & t-SNE!"
        assert _sanitize_note_filename(title) == f"{title}.md"

    def test_removes_path_separators(self):
        assert _sanitize_note_filename("a/b\\c") == "abc.md"

    def test_keeps_ascii_punctuation(self):
        title = 'Lecture 3: Trees? "Gini" <5> | #1 50% *'
        assert _sanitize_note_filename(title) == f"{title}.md"

    def test_collapses_whitespace_and_control_chars(self):
        assert _sanitize_note_filename("a \t\n  b\x00c") == "a bc.md"

    def test_collapses_dot_runs_and_strips_leading_dots(self):
        assert _sanitize_note_filename("..hidden...title.") == "hidden.title.md"

    def test_empty_after_sanitize_falls_back_to_note(self):
        assert _sanitize_note_filename("///") == "note.md"

    def test_long_title_fits_filename_byte_limit(self):
        result = _sanitize_note_filename("数" * 500)
        assert len(result.encode("utf-8")) <= 255
        assert result.endswith(".md")
        assert set(result[:-3]) == {"数"}

    def test_japanese_preserved(self):
        assert _sanitize_note_filename("にほんご カタカナ") == "にほんご カタカナ.md"


class TestUpdateMarkdownTitle:
    """Tests for _update_markdown_title helper."""

    def test_replaces_existing_h1(self):
        content = "# Old Title\n\nBody text here."
        result = _update_markdown_title(content, "New Title")
        assert result == "# New Title\n\nBody text here."

    def test_prepends_h1_when_none_exists(self):
        content = "Just body text."
        result = _update_markdown_title(content, "Added Title")
        assert result == "# Added Title\n\nJust body text."

    def test_only_replaces_first_h1(self):
        content = "# First\n\n# Second\n\nBody."
        result = _update_markdown_title(content, "Replaced")
        assert result == "# Replaced\n\n# Second\n\nBody."

    def test_strips_newlines_from_title(self):
        result = _update_markdown_title("# Old\n\nBody", "Line1\nLine2")
        assert "# Line1 Line2" in result
        assert "\n\nBody" in result

    def test_preserves_content_after_h1(self):
        content = "# Title\n\n## Section\n\nParagraph."
        result = _update_markdown_title(content, "New")
        assert result == "# New\n\n## Section\n\nParagraph."

    def test_h2_is_not_replaced(self):
        content = "## SubTitle\n\nBody."
        result = _update_markdown_title(content, "Top Title")
        assert result == "# Top Title\n\n## SubTitle\n\nBody."


class TestRenameNoteAPI:
    """Test suite for PATCH /task/{task_id}/title endpoint."""

    @pytest.mark.parametrize(
        ("original", "expected"),
        [
            ("# Old Title\n\nContent here.", "# New Title\n\nContent here."),
            ("# \n\nBody", "# New Title\n\nBody"),
            ("#\r\n\r\nBody", "# New Title\r\n\r\nBody"),
            ("```\n# code\n```\n\n  # Old\nBody", "```\n# code\n```\n\n# New Title\nBody"),
            ("~~~\n# code\n~~~", "# New Title\n\n~~~\n# code\n~~~"),
        ],
    )
    def test_rename_success_local(self, authenticated_client, test_data_dir, original, expected):
        """Rename updates H1, renames file, increments version."""
        with (
            patch("app.notes.note_helpers._use_object_storage", return_value=False),
            patch("app.notes.note_helpers.resolve_user_task_folder") as mock_resolve,
        ):
            task_dir = test_data_dir / "task-rename"
            task_dir.mkdir(parents=True, exist_ok=True)
            note_file = task_dir / "note.md"
            note_file.write_bytes(original.encode())
            # Create version file
            version_file = task_dir / ".note_version"
            version_file.write_text("3", encoding="utf-8")

            mock_resolve.return_value = str(task_dir)

            response = authenticated_client.patch(
                "/api/html_notes/task/task-rename/title",
                json={"new_title": "New Title"},
            )

            assert response.status_code == 200
            data = response.json()
            assert data["success"] is True
            assert data["new_title"] == "New Title"
            assert data["new_file_name"] == "New Title.md"

            # Old file should be removed, new file should exist
            assert not note_file.exists()
            new_file = task_dir / "New Title.md"
            assert new_file.exists()
            assert new_file.read_bytes() == expected.encode()

            # Version should be incremented
            assert version_file.read_text(encoding="utf-8") == "4"

    def test_rename_ignores_generated_image_sidecar(self, authenticated_client, test_data_dir):
        """A newer note_with_images.md does not stand in for the note being renamed."""
        with (
            patch("app.notes.note_helpers._use_object_storage", return_value=False),
            patch("app.notes.note_helpers.resolve_user_task_folder") as mock_resolve,
        ):
            task_dir = test_data_dir / "task-sidecar"
            task_dir.mkdir(parents=True, exist_ok=True)
            note_file = task_dir / "note.md"
            note_file.write_text("# Old Title\n\nContent here.", encoding="utf-8")
            sidecar = task_dir / "note_with_images.md"
            sidecar.write_text("# Converted\n\nImage sidecar.", encoding="utf-8")
            os.utime(note_file, (1000, 1000))
            os.utime(sidecar, (2000, 2000))
            (task_dir / ".note_version").write_text("3", encoding="utf-8")
            mock_resolve.return_value = str(task_dir)

            response = authenticated_client.patch(
                "/api/html_notes/task/task-sidecar/title",
                json={"new_title": "New Title"},
            )

            assert response.status_code == 200, response.text
            assert response.json()["new_file_name"] == "New Title.md"
            assert (task_dir / "New Title.md").read_text(encoding="utf-8").startswith("# New Title")
            assert not note_file.exists()
            assert sidecar.exists()

    def test_rename_same_filename_no_delete(self, authenticated_client, test_data_dir):
        """When new title produces the same filename, old file is not deleted."""
        with (
            patch("app.notes.note_helpers._use_object_storage", return_value=False),
            patch("app.notes.note_helpers.resolve_user_task_folder") as mock_resolve,
        ):
            task_dir = test_data_dir / "task-same"
            task_dir.mkdir(parents=True, exist_ok=True)
            note_file = task_dir / "note.md"
            note_file.write_text("# note\n\nBody.", encoding="utf-8")
            (task_dir / ".note_version").write_text("1", encoding="utf-8")

            mock_resolve.return_value = str(task_dir)

            response = authenticated_client.patch(
                "/api/html_notes/task/task-same/title",
                json={"new_title": "note"},
            )

            assert response.status_code == 200
            assert note_file.exists()

    def test_rename_not_found(self, authenticated_client, test_data_dir):
        """Rename returns 404 when no note file exists."""
        with (
            patch("app.notes.note_helpers._use_object_storage", return_value=False),
            patch("app.notes.note_helpers.resolve_user_task_folder") as mock_resolve,
        ):
            task_dir = test_data_dir / "task-empty"
            task_dir.mkdir(parents=True, exist_ok=True)
            mock_resolve.return_value = str(task_dir)

            response = authenticated_client.patch(
                "/api/html_notes/task/task-empty/title",
                json={"new_title": "Whatever"},
            )

            assert response.status_code == 404

    def test_rename_invalid_task_id(self, authenticated_client):
        """Path traversal in task_id returns 400."""
        for bad_id in ["../etc", "a/b", "a\\b", ".."]:
            response = authenticated_client.patch(
                f"/api/html_notes/task/{bad_id}/title",
                json={"new_title": "X"},
            )
            assert response.status_code in [400, 404, 405]

    def test_rename_empty_title_rejected(self, authenticated_client):
        """Empty new_title is rejected by Pydantic validation (min_length=1)."""
        response = authenticated_client.patch(
            "/api/html_notes/task/task-x/title",
            json={"new_title": ""},
        )
        assert response.status_code == 422

    def test_rename_unauthenticated(self, client):
        """Rename without auth returns 401."""
        response = client.patch(
            "/api/html_notes/task/task-x/title",
            json={"new_title": "X"},
        )
        assert response.status_code == 401

    def test_rename_s3_success(self, authenticated_client):
        """Rename works with S3 storage."""
        with (
            patch("app.notes.note_helpers._use_object_storage", return_value=True),
            patch("app.notes.note_helpers.S3Service") as mock_s3_cls,
        ):
            mock_s3 = MagicMock()
            listed = [{"name": "users/testuser/tasks/task-s3/old-note.md", "size": 100}]

            # Note discovery lists the task folder strictly.
            mock_s3.list_files.return_value = listed
            mock_s3.list_files_strict.return_value = listed

            # Reads return markdown content; the version file is absent.
            def get_object(**kwargs):
                if kwargs["Key"].endswith("/.note_version"):
                    raise ClientError({"Error": {"Code": "NoSuchKey"}}, "GetObject")
                return {"Body": BytesIO(b"# Old Note\n\nBody.")}

            mock_s3.s3_client.get_object.side_effect = get_object

            # note_store save path: put_object
            mock_s3.s3_client.put_object.return_value = None

            # _delete_note_file: delete_object
            mock_s3.s3_client.delete_object.return_value = None

            mock_s3_cls.return_value = mock_s3

            response = authenticated_client.patch(
                "/api/html_notes/task/task-s3/title",
                json={"new_title": "Renamed Note"},
            )

            assert response.status_code == 200
            data = response.json()
            assert data["success"] is True
            assert data["new_file_name"] == "Renamed Note.md"
