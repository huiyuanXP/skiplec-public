"""One account inventory covers every storage layout."""

import os
from pathlib import Path
from unittest.mock import patch

import pytest

from app.kernel.history_usage import HistoryUsage, StoredFiles
from app.shared.path_helper import get_app_path
from app.shared.s3_service import S3Service


def test_object_listing_failure_propagates() -> None:
    with patch.object(S3Service, "list_files_strict", side_effect=OSError("listing failed")):
        with pytest.raises(OSError, match="listing failed"):
            StoredFiles.load("learner")


def test_object_inventory_indexes_all_candidates_once() -> None:
    files = {
        "users/learner/tasks/week/note.md": 1,
        "users/learner/task/week/note.md": 2,
        "learner/tasks/week/note.md": 3,
        "learner/task/week/note.md": 4,
        "users/learner/tasks/week/files/note.md": 5,
    }
    nested = {"users/learner/tasks/week/sub/empty": 0}
    objects = files | nested | {"users/learner/tasks/week2/note.md": 6}
    prefixes: list[str] = []

    def listing(prefix: str) -> list[dict[str, str | int]]:
        prefixes.append(prefix)
        return [{"name": key, "size": size} for key, size in objects.items() if key.startswith(prefix)]

    with patch.object(S3Service, "list_files_strict", side_effect=listing):
        stored = StoredFiles.load("learner")
        folder = get_app_path("users/learner/tasks/week")
        assert stored.file(os.path.join(folder, "note.md")) == files
        assert stored.tree(folder) == files | nested
        assert stored.file(folder) == {}
        assert stored.tree(folder + "/missing") == {}
    assert sorted(prefixes) == ["learner/task/", "learner/tasks/", "users/learner/"]


def test_local_inventory_excludes_exports_and_symlinks(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr("app.shared.storage_utils.use_object_storage", lambda: False)
    monkeypatch.setattr("app.shared.path_helper.get_data_dir", lambda: str(tmp_path))
    root = tmp_path / "users" / "learner"
    legacy = tmp_path / "learner"
    (root / "exports").mkdir(parents=True)
    legacy.mkdir()
    (legacy / "old").write_bytes(b"old")
    (root / "note").write_bytes(b"note")
    (root / "exports" / "copy").write_bytes(b"export")
    (root / "link").symlink_to(root / "note")
    (root / "dir").symlink_to(legacy)
    stored = StoredFiles.load("learner")
    assert stored.tree(str(root)) == {str(root / "note"): 4}
    assert stored.file(str(root / "exports/../note")) == {str(root / "note"): 4}
    assert stored.tree(str(legacy)) == {str(legacy / "old"): 3}

    original = os.lstat

    def stat_during_purge(path: str) -> os.stat_result:
        if path == str(root / "note"):
            raise FileNotFoundError(path)
        return original(path)

    with patch("os.lstat", side_effect=stat_during_purge):
        assert StoredFiles.load("learner").tree(str(root)) == {}
    with patch("os.lstat", side_effect=PermissionError("stat failed")):
        with pytest.raises(PermissionError, match="stat failed"):
            StoredFiles.load("learner")
    with patch("os.scandir", side_effect=PermissionError("access denied")):
        with pytest.raises(PermissionError, match="access denied"):
            StoredFiles.load("learner")


@pytest.mark.parametrize("whole_first", [True, False])
def test_usage_tracks_shared_files_and_parts(whole_first: bool) -> None:
    items = {
        "note": {"file": 10, "attachment": 5},
        "translation": {"file#translation:1": 3},
        "conversation": {"attachment": 5},
        "other": {"file#translation:2": 2},
    }
    usage = HistoryUsage(items if whole_first else dict(reversed(items.items())))
    assert usage.bytes == 15
    usage.drop("translation")
    assert usage.bytes == 15
    usage.drop("note")
    assert usage.bytes == 7
    usage.drop("conversation")
    assert usage.bytes == 2
    usage.drop("other")
    assert usage.bytes == 0
