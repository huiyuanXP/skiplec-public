"""Tests for _build_note_item: verifies filename-based display_name and no content reads."""

from unittest.mock import patch


class TestBuildNoteItemFilenameDisplay:
    """Verify _build_note_item uses filename as display_name without reading file content."""

    def _make_local_note_item(self, tmp_path, file_name: str):
        """Helper: call _build_note_item in local-storage mode with a real temp file."""
        from app.notes.note_helpers import _build_note_item

        task_dir = tmp_path / "task-abc"
        task_dir.mkdir()
        note_file = task_dir / file_name
        note_file.write_text("<h1>Should never be read</h1>", encoding="utf-8")

        with patch("app.notes.note_helpers._use_object_storage", return_value=False):
            with patch("app.notes.note_helpers.resolve_user_task_folder", return_value=str(task_dir)):
                return _build_note_item("testuser", "task-abc", file_name)

    def test_html_display_name_is_filename_without_extension(self, tmp_path):
        """display_name for note.html should be 'note'."""
        item = self._make_local_note_item(tmp_path, "note.html")
        assert item.display_name == "note"

    def test_markdown_display_name_is_filename_without_extension(self, tmp_path):
        """display_name for my-lecture.md should be 'my-lecture'."""
        item = self._make_local_note_item(tmp_path, "my-lecture.md")
        assert item.display_name == "my-lecture"

    def test_multi_dot_filename_strips_only_last_extension(self, tmp_path):
        """display_name for file.v2.html should be 'file.v2'."""
        item = self._make_local_note_item(tmp_path, "file.v2.html")
        assert item.display_name == "file.v2"

    def test_file_content_is_never_read(self, tmp_path):
        """_read_file_content must NOT be called during list (performance guarantee)."""
        from app.notes.note_helpers import _build_note_item

        task_dir = tmp_path / "task-perf"
        task_dir.mkdir()
        note_file = task_dir / "note.html"
        note_file.write_text("<h1>Content</h1>", encoding="utf-8")

        with patch("app.notes.note_helpers._use_object_storage", return_value=False):
            with patch("app.notes.note_helpers.resolve_user_task_folder", return_value=str(task_dir)):
                with patch("app.notes.note_helpers._read_file_content") as mock_read:
                    _build_note_item("testuser", "task-perf", "note.html")
                    mock_read.assert_not_called()

    def test_note_type_is_html(self, tmp_path):
        """NoteItem for .html file has note_type='html'."""
        item = self._make_local_note_item(tmp_path, "slides.html")
        assert item.note_type == "html"

    def test_note_type_is_markdown(self, tmp_path):
        """NoteItem for .md file has note_type='markdown'."""
        item = self._make_local_note_item(tmp_path, "slides.md")
        assert item.note_type == "markdown"

    def test_s3_display_name_uses_filename(self):
        """S3 mode: display_name also derived from file_name, not S3 object content."""
        from app.notes.note_helpers import _build_note_item

        s3_obj = {
            "name": "users/testuser/tasks/task-s3/summary.html",
            "size": 5000,
            "last_modified": None,
        }

        with patch("app.notes.note_helpers._use_object_storage", return_value=True):
            with patch("app.notes.note_helpers._read_file_content") as mock_read:
                item = _build_note_item("testuser", "task-s3", "summary.html", s3_obj=s3_obj)
                assert item.display_name == "summary"
                mock_read.assert_not_called()


class TestListEndpointNoContentRead:
    """Integration-level: list endpoint must not trigger any file content reads."""

    def test_list_local_does_not_read_content(self, authenticated_client, test_data_dir):
        """GET /api/html_notes/list must not call _read_file_content for any file."""
        task_base = test_data_dir / "task"
        task_base.mkdir(parents=True, exist_ok=True)
        # Create one note in each task. The list endpoint intentionally returns
        # only the best note per task, and content should never be read.
        for i in range(5):
            task_dir = task_base / f"task-list-perf-{i}"
            task_dir.mkdir(exist_ok=True)
            (task_dir / f"note{i}.html").write_text(f"<h1>Note {i}</h1>", encoding="utf-8")

        with patch("app.notes.routes._use_object_storage", return_value=False):
            with patch("app.notes.routes.get_user_tasks_dir", return_value=str(task_base)):
                with patch(
                    "app.notes.note_helpers.resolve_user_task_folder",
                    side_effect=lambda _username, task_id: str(task_base / task_id),
                ):
                    with patch("app.notes.note_helpers._read_file_content") as mock_read:
                        response = authenticated_client.get("/api/html_notes/list")

        assert response.status_code == 200
        notes = response.json()
        assert len(notes) == 5
        mock_read.assert_not_called()

    def test_list_returns_filename_as_display_name(self, authenticated_client, test_data_dir):
        """Each note in list response has display_name equal to filename without extension."""
        task_base = test_data_dir / "task"
        task_base.mkdir(parents=True, exist_ok=True)
        task_dir = task_base / "task-display"
        task_dir.mkdir(exist_ok=True)
        (task_dir / "my-lecture.html").write_text("<html></html>", encoding="utf-8")

        with patch("app.notes.routes._use_object_storage", return_value=False):
            with patch("app.notes.routes.get_user_tasks_dir", return_value=str(task_base)):
                with patch(
                    "app.notes.note_helpers.resolve_user_task_folder",
                    side_effect=lambda _username, task_id: str(task_base / task_id),
                ):
                    response = authenticated_client.get("/api/html_notes/list")

        assert response.status_code == 200
        notes = response.json()
        matching = [n for n in notes if n["file_name"] == "my-lecture.html"]
        assert len(matching) == 1
        assert matching[0]["display_name"] == "my-lecture"
