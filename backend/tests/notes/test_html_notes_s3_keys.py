"""Object storage reads, listing and note file selection for HTML and Markdown notes."""

from unittest.mock import Mock, patch

import pytest


class TestS3KeyFormatHelpers:
    def test_get_s3_key_for_task_file_basic(self):
        """Test basic S3 key generation for task file."""
        from app.notes.note_helpers import _get_s3_key_for_task_file

        key = _get_s3_key_for_task_file("testuser", "task-123", "note.html")

        assert key == "users/testuser/tasks/task-123/note.html"

    def test_get_s3_key_for_task_file_no_file_path(self):
        """Test S3 key generation for task folder without specific file."""
        from app.notes.note_helpers import _get_s3_key_for_task_file

        key = _get_s3_key_for_task_file("testuser", "task-123", "")

        assert key == "users/testuser/tasks/task-123"

    def test_get_s3_key_for_task_file_with_subdirectory(self):
        """Test S3 key generation for file in subdirectory."""
        from app.notes.note_helpers import _get_s3_key_for_task_file

        key = _get_s3_key_for_task_file("testuser", "task-123", "frames/frame001.jpg")

        assert key == "users/testuser/tasks/task-123/frames/frame001.jpg"

    def test_get_s3_key_windows_path_normalization(self):
        """Test Windows-style paths are normalized to forward slashes."""
        from app.notes.note_helpers import _get_s3_key_for_task_file

        # Windows-style path with backslashes
        key = _get_s3_key_for_task_file("user", "task-id", "subdir\\file.txt")

        # Should normalize to forward slashes
        assert "\\" not in key
        assert "/" in key
        assert key == "users/user/tasks/task-id/subdir/file.txt"


class TestReadFileContentS3Keys:
    """Reading note content from object storage."""

    @pytest.fixture
    def mock_s3_service(self):
        """Mock S3Service."""
        with patch("app.notes.note_helpers.S3Service") as mock_s3_class:
            mock_s3 = Mock()
            mock_s3.bucket_name = "test-bucket"
            mock_s3.s3_client = Mock()
            mock_s3_class.return_value = mock_s3
            yield mock_s3

    @pytest.fixture
    def mock_use_s3(self):
        """Mock object storage check."""
        with patch("app.notes.note_helpers._use_object_storage", return_value=True):
            yield

    @pytest.fixture
    def mock_key_helper(self):
        """Mock S3 key helper."""
        with patch("app.notes.note_helpers._get_s3_key_for_task_file") as mock_helper:
            yield mock_helper

    def test_read_file_content_uses_new_key_format(self, mock_s3_service, mock_use_s3, mock_key_helper):
        """Test _read_file_content uses new S3 key format helper."""
        from app.notes.note_helpers import _read_file_content

        mock_key_helper.return_value = "testuser/task/task-123/note.html"
        mock_s3_service.s3_client.get_object.return_value = {"Body": Mock(read=lambda: b"<html>content</html>")}

        content = _read_file_content("testuser", "task-123", "note.html")

        # Verify new key format helper was called
        mock_key_helper.assert_called_once_with("testuser", "task-123", "note.html")

        # Verify S3 was accessed with correct key
        mock_s3_service.s3_client.get_object.assert_called_once_with(
            Bucket="test-bucket", Key="testuser/task/task-123/note.html"
        )

    def test_read_file_content_handles_missing_key(self, mock_s3_service, mock_use_s3, mock_key_helper):
        """Test _read_file_content handles None key from helper."""
        from app.notes.note_helpers import _read_file_content

        # Key helper returns None
        mock_key_helper.return_value = None

        content = _read_file_content("testuser", "task-123", "missing.html")

        # Should return None without attempting S3 access
        assert content is None
        mock_s3_service.s3_client.get_object.assert_not_called()

    def test_read_file_content_byte_limit(self, mock_s3_service, mock_use_s3, mock_key_helper):
        """Test _read_file_content respects byte limit."""
        from app.notes.note_helpers import _read_file_content

        mock_key_helper.return_value = "testuser/task/task-123/large.html"

        # Create mock body that returns large content
        large_content = b"x" * 10000
        import io

        mock_body = io.BytesIO(large_content)
        mock_s3_service.s3_client.get_object.return_value = {"Body": mock_body}

        content = _read_file_content("testuser", "task-123", "large.html", byte_limit=5000)

        # Should only read up to byte limit
        assert len(content) <= 5000

    def test_read_file_content_s3_error_handling(self, mock_s3_service, mock_use_s3, mock_key_helper):
        """Test _read_file_content handles S3 errors gracefully."""
        from botocore.exceptions import ClientError

        from app.notes.note_helpers import _read_file_content

        mock_key_helper.return_value = "testuser/task/task-123/error.html"
        mock_s3_service.s3_client.get_object.side_effect = ClientError(
            {"Error": {"Code": "NoSuchKey", "Message": "Not found"}}, "GetObject"
        )

        content = _read_file_content("testuser", "task-123", "error.html")

        # Should return None on error
        assert content is None


class TestListNotesS3Keys:
    """Listing notes from object storage."""

    @pytest.fixture
    def mock_s3_service(self):
        """Mock S3Service."""
        with patch("app.notes.routes.S3Service") as mock_s3_class:
            mock_s3 = Mock()
            mock_s3.bucket_name = "test-bucket"
            mock_s3.list_files_strict = Mock()
            mock_s3_class.return_value = mock_s3
            yield mock_s3

    def test_list_notes_uses_new_prefix_format(self, mock_s3_service):
        """Test _list_notes_from_s3 queries candidate prefixes including users/{username}/tasks/."""
        from app.notes.routes import _list_notes_from_s3

        mock_s3_service.list_files_strict.return_value = [
            {"name": "users/testuser/tasks/task-123/note.md", "size": 100, "last_modified": 1000.0}
        ]

        with patch("app.notes.routes._build_note_item") as mock_build:
            mock_note = Mock(note_type="markdown")
            mock_build.return_value = mock_note
            notes = _list_notes_from_s3("testuser")

            assert len(notes) == 1
            called_prefixes = [call.kwargs.get("prefix") for call in mock_s3_service.list_files_strict.call_args_list]
            assert "users/testuser/tasks/" in called_prefixes

    def test_list_notes_prefix_candidates(self):
        """Test _note_s3_prefix_candidates generates expected prefixes."""
        from app.notes.routes import _note_s3_prefix_candidates

        prefixes = _note_s3_prefix_candidates("testuser")
        assert prefixes == [
            "users/testuser/tasks/",
            "users/testuser/task/",
            "testuser/task/",
        ]

    def test_list_notes_filters_non_note_files(self, mock_s3_service):
        """Test _list_notes_from_s3 correctly filters out non-note files."""
        from app.notes.routes import _list_notes_from_s3

        mock_s3_service.list_files_strict.side_effect = [
            [
                {"name": "users/user/tasks/task-1/image1.jpg", "size": 200, "last_modified": 1000.0},
                {"name": "users/user/tasks/task-1/data.json", "size": 300, "last_modified": 1000.0},
                {"name": "users/user/tasks/task-1/note.md", "size": 400, "last_modified": 1000.0},
            ],
            [],
            [],
        ]

        with patch("app.notes.routes._build_note_item") as mock_build:
            mock_note = Mock(note_type="markdown")
            mock_build.return_value = mock_note
            notes = _list_notes_from_s3("user")

            assert len(notes) == 1
            mock_build.assert_called_once_with("user", "task-1", "note.md", s3_obj={"name": "users/user/tasks/task-1/note.md", "size": 400, "last_modified": 1000.0})

    def test_list_notes_prefers_markdown_over_html(self, mock_s3_service):
        """Test _list_notes_from_s3 prefers markdown note over html note for same task."""
        from app.notes.routes import _list_notes_from_s3

        mock_s3_service.list_files_strict.side_effect = [
            [
                {"name": "users/user/tasks/task-1/note.html", "size": 200, "last_modified": 1000.0},
                {"name": "users/user/tasks/task-1/note.md", "size": 300, "last_modified": 1000.0},
            ],
            [],
            [],
        ]

        html_note = Mock(note_type="html")
        md_note = Mock(note_type="markdown")

        def side_effect_build(username, task_id, file_name, s3_obj=None):
            return md_note if file_name.endswith(".md") else html_note

        with patch("app.notes.routes._build_note_item", side_effect=side_effect_build):
            notes = _list_notes_from_s3("user")
            assert len(notes) == 1
            assert notes[0] is md_note


    def test_list_notes_ignores_markdown_in_task_subfolders(self, mock_s3_service):
        """Backups (note_history/) and chapter checkpoints (note_parts/) are not notes."""
        from app.notes.routes import _list_notes_from_s3

        mock_s3_service.list_files_strict.side_effect = [
            [
                {"name": "users/user/tasks/task-1/note_history/20261101T083000Z-a.md", "size": 1, "last_modified": 1.0},
                {"name": "users/user/tasks/task-1/note_parts/ch_01.md", "size": 1, "last_modified": 1.0},
                {"name": "users/user/tasks/task-1/统计.md", "size": 1, "last_modified": 1.0},
            ],
            [],
            [],
        ]

        with patch("app.notes.routes._build_note_item", return_value=Mock(note_type="markdown")) as mock_build:
            notes = _list_notes_from_s3("user")

        assert len(notes) == 1
        assert [c.args[2] for c in mock_build.call_args_list] == ["统计.md"]


def test_find_note_md_file_ignores_newer_markdown_in_subfolders():
    from datetime import datetime

    from app.notes.note_helpers import _find_note_md_file

    s3 = Mock()
    s3.list_files.return_value = [
        {"name": "users/u/tasks/t1/Lecture.md", "last_modified": datetime(2026, 1, 1)},
        {"name": "users/u/tasks/t1/note_history/20261101T083000Z-Lecture.md", "last_modified": datetime(2026, 11, 1)},
        {"name": "users/u/tasks/t1/note_parts/enrich/ch_01.md", "last_modified": datetime(2026, 11, 2)},
    ]
    with (
        patch("app.notes.note_helpers._use_object_storage", return_value=True),
        patch("app.notes.note_helpers.S3Service", return_value=s3),
    ):
        assert _find_note_md_file("u", "t1") == "Lecture.md"


def test_find_note_md_file_ignores_generated_image_sidecar(tmp_path):
    import os
    from datetime import datetime

    from app.notes.note_helpers import _find_note_md_file

    (tmp_path / "note.md").write_text("# Note\n", encoding="utf-8")
    sidecar = tmp_path / "note_with_images.md"
    sidecar.write_text("# Sidecar\n", encoding="utf-8")
    os.utime(tmp_path / "note.md", (1000, 1000))
    os.utime(sidecar, (2000, 2000))

    with (
        patch("app.notes.note_helpers._use_object_storage", return_value=False),
        patch("app.notes.note_helpers.resolve_user_task_folder", return_value=str(tmp_path)),
    ):
        assert _find_note_md_file("u", "t1") == "note.md"

    s3 = Mock()
    s3.list_files.return_value = [
        {"name": "users/u/tasks/t1/note.md", "last_modified": datetime(2026, 1, 1)},
        {"name": "users/u/tasks/t1/note_with_images.md", "last_modified": datetime(2026, 11, 1)},
    ]
    with (
        patch("app.notes.note_helpers._use_object_storage", return_value=True),
        patch("app.notes.note_helpers.S3Service", return_value=s3),
    ):
        assert _find_note_md_file("u", "t1") == "note.md"


class TestS3KeyMigrationScenarios:
    def test_old_format_keys_not_found(self):
        """Test that old format keys are no longer used."""
        from app.notes.note_helpers import _get_s3_key_for_task_file

        key = _get_s3_key_for_task_file("user", "folder", "file.txt")

        # Verify new format is used
        assert key.startswith("users/")
        assert not key.startswith("task/")
        assert key == "users/user/tasks/folder/file.txt"

    def test_consistent_key_format_across_operations(self):
        """Test that all operations use consistent S3 key format."""
        from app.notes.note_helpers import _get_s3_key_for_task_file

        # Test various file types
        test_cases = [
            ("user", "task-1", "note.html", "users/user/tasks/task-1/note.html"),
            ("user", "task-1", "note.md", "users/user/tasks/task-1/note.md"),
            ("user", "task-1", "frames/img.jpg", "users/user/tasks/task-1/frames/img.jpg"),
            ("user", "task-1", "transcript.json", "users/user/tasks/task-1/transcript.json"),
        ]

        for username, task_id, file_path, expected_key in test_cases:
            key = _get_s3_key_for_task_file(username, task_id, file_path)

            # All should follow same format
            assert key == expected_key
            assert key.startswith(f"users/{username}/tasks/")

    def test_debug_logging_for_key_resolution(self):
        """Test that debug logging is present for S3 key resolution."""
        from app.notes.note_helpers import _get_s3_key_for_task_file

        with patch("app.notes.note_helpers.logger") as mock_logger:
            _get_s3_key_for_task_file("user", "task-123", "file.txt")

            mock_logger.debug.assert_called_once()
            assert mock_logger.debug.call_args.args == ("Note storage key computed",)
            extra = mock_logger.debug.call_args.kwargs["extra"]
            assert extra["event_action"] == "note_key_compute"
            assert extra["fields"]["s3_key"] == "users/user/tasks/task-123/file.txt"


class TestNoteFilesAreTopLevelOnly:
    def test_list_notes_ignores_nested_markdown(self):
        from app.notes.routes import _list_notes_from_s3

        objects = [
            {"name": "users/user/tasks/task-1/note_parts/ch_01.md", "size": 10, "last_modified": None},
            {"name": "users/user/tasks/task-1/Lecture Title.md", "size": 20, "last_modified": None},
        ]
        with patch("app.notes.routes.S3Service") as mock_s3_class:
            mock_s3_class.return_value.list_files_strict.side_effect = [objects, [], []]
            notes = _list_notes_from_s3("user")

        assert [note.file_name for note in notes] == ["Lecture Title.md"]
        assert notes[0].display_name == "Lecture Title"

    def test_find_note_md_file_ignores_nested_markdown(self):
        from datetime import datetime, timezone

        from app.notes.note_helpers import _find_note_md_file

        objects = [
            {"name": "users/user/tasks/task-1/Lecture Title.md", "last_modified": datetime(2026, 1, 1, tzinfo=timezone.utc)},
            {"name": "users/user/tasks/task-1/note_parts/ch_04.md", "last_modified": datetime(2026, 2, 1, tzinfo=timezone.utc)},
        ]
        with (
            patch("app.notes.note_helpers._use_object_storage", return_value=True),
            patch("app.notes.note_helpers.S3Service") as mock_s3_class,
        ):
            mock_s3_class.return_value.list_files.return_value = objects
            assert _find_note_md_file("user", "task-1") == "Lecture Title.md"


def test_share_note_selection_uses_only_formal_s3_prefix_and_matches_read_content():
    from datetime import datetime, timezone
    from io import BytesIO

    from app.notes import share_helpers

    objects = [
        {"name": "users/u/tasks/t1/Newest.md", "last_modified": datetime(2026, 3, 1, tzinfo=timezone.utc)},
        {"name": "users/u/tasks/t1/Older.md", "last_modified": datetime(2026, 1, 1, tzinfo=timezone.utc)},
        {"name": "users/u/tasks/t1/.hidden.md", "last_modified": datetime(2026, 5, 1, tzinfo=timezone.utc)},
        {"name": "users/u/tasks/t1/note_parts/ch_01.md", "last_modified": datetime(2026, 6, 1, tzinfo=timezone.utc)},
        {"name": "users/u/task/t1/Legacy.md", "last_modified": datetime(2026, 7, 1, tzinfo=timezone.utc)},
    ]
    s3 = Mock()
    s3.bucket_name = "test-bucket"
    s3.list_files_strict.side_effect = lambda prefix: [obj for obj in objects if obj["name"].startswith(prefix)]
    s3.s3_client.get_object.return_value = {"Body": BytesIO(b"# Newest\n\nnewest body\n")}
    with (
        patch("app.notes.share_helpers._use_object_storage", return_value=True),
        patch("app.notes.note_helpers._use_object_storage", return_value=True),
        patch("app.notes.share_helpers.S3Service", return_value=s3),
        patch("app.notes.note_helpers.S3Service", return_value=s3),
        patch("app.notes.share_helpers.paper_document_ids", return_value=set()),
    ):
        assert share_helpers.find_note_file_metadata("u", "t1") == ("Newest.md", "markdown")
        assert share_helpers.find_note_file("u", "t1") == (
            "Newest.md",
            "markdown",
            "# Newest\n\nnewest body\n",
        )

    assert [call.kwargs.get("prefix") for call in s3.list_files_strict.call_args_list] == [
        "users/u/tasks/t1/",
        "users/u/tasks/t1/",
    ]
    s3.s3_client.get_object.assert_called_once_with(
        Bucket="test-bucket",
        Key="users/u/tasks/t1/Newest.md",
    )


def test_share_note_selection_ignores_legacy_only_s3_prefix():
    from datetime import datetime, timezone

    from app.notes import share_helpers

    objects = [
        {"name": "users/u/task/t1/Legacy.md", "last_modified": datetime(2026, 7, 1, tzinfo=timezone.utc)},
        {"name": "u/task/t1/Old.md", "last_modified": datetime(2026, 8, 1, tzinfo=timezone.utc)},
    ]
    s3 = Mock()
    s3.list_files_strict.side_effect = lambda prefix: [obj for obj in objects if obj["name"].startswith(prefix)]
    with (
        patch("app.notes.share_helpers._use_object_storage", return_value=True),
        patch("app.notes.note_helpers._use_object_storage", return_value=True),
        patch("app.notes.share_helpers.S3Service", return_value=s3),
        patch("app.notes.note_helpers.S3Service", return_value=s3),
        patch("app.notes.share_helpers.paper_document_ids", return_value=set()),
    ):
        assert share_helpers.find_note_file_metadata("u", "t1") is None
        assert share_helpers.find_note_file("u", "t1") is None

    assert [call.kwargs.get("prefix") for call in s3.list_files_strict.call_args_list] == [
        "users/u/tasks/t1/",
        "users/u/tasks/t1/",
    ]
