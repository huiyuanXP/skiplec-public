"""Strict cleanup propagates storage failures instead of acknowledging deletion."""

from unittest.mock import patch

import pytest

from app.notes.note_helpers import _delete_note_file


@pytest.mark.parametrize("failure", [False, RuntimeError("S3 unavailable")])
def test_strict_cleanup_reports_s3_failure(failure):
    with patch("app.notes.note_helpers._use_object_storage", return_value=True), \
         patch("app.notes.note_helpers.S3Service") as storage:
        delete = storage.return_value.s3_client.delete_object
        if isinstance(failure, Exception):
            delete.side_effect = failure
        else:
            delete.return_value = failure
        with pytest.raises(RuntimeError):
            _delete_note_file("testuser", "folder", "note.md", strict=True)


def test_strict_cleanup_allows_idempotent_s3_delete():
    with patch("app.notes.note_helpers._use_object_storage", return_value=True), \
         patch("app.notes.note_helpers.S3Service") as storage:
        storage.return_value.s3_client.delete_object.return_value = {"ResponseMetadata": {"HTTPStatusCode": 204}}
        _delete_note_file("testuser", "folder", "note.md", strict=True)


def test_strict_cleanup_allows_missing_local_file(tmp_path):
    with patch("app.notes.note_helpers._use_object_storage", return_value=False), \
         patch("app.notes.note_helpers.resolve_user_task_folder", return_value=str(tmp_path)):
        _delete_note_file("testuser", "folder", "note.md", strict=True)
