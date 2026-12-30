"""Recursive listing and strictly synchronized byte writes of UniversalFileHandler."""

import pytest

from app.shared import path_helper
from app.shared.path_helper import UniversalFileHandler


class _Storage:
    def __init__(self, keys=(), fail_listing=False):
        self.keys = list(keys)
        self.fail_listing = fail_listing

    def list_files_strict(self, prefix=None):
        if self.fail_listing:
            raise RuntimeError("listing unavailable")
        return [{"name": key} for key in self.keys if key.startswith(prefix or "")]


@pytest.fixture
def task_dir(tmp_path, monkeypatch):
    data_root = tmp_path / "data"
    data_root.mkdir()
    monkeypatch.setattr(path_helper, "get_app_dir", lambda _: str(data_root))
    folder = data_root / "users" / "guest_1" / "tasks" / "task1"
    folder.mkdir(parents=True)
    return folder


def test_list_tree_merges_nested_local_and_object_storage_files(task_dir, monkeypatch):
    (task_dir / "slides_img").mkdir()
    (task_dir / "note.md").write_text("# n")
    (task_dir / "slides_img" / "p1.png").write_bytes(b"1")
    storage = _Storage(
        ["users/guest_1/tasks/task1/note.md", "users/guest_1/tasks/task1/pdfs/a.pdf", "users/guest_1/tasks/task10/x"]
    )
    monkeypatch.setattr(path_helper, "use_object_storage", lambda: True)
    monkeypatch.setattr(UniversalFileHandler, "_get_s3_service", staticmethod(lambda: storage))

    assert UniversalFileHandler.list_tree(str(task_dir)) == ["note.md", "pdfs/a.pdf", "slides_img/p1.png"]


def test_list_tree_of_a_missing_folder_is_empty(task_dir, monkeypatch):
    monkeypatch.setattr(path_helper, "use_object_storage", lambda: False)

    assert UniversalFileHandler.list_tree(str(task_dir / "missing")) == []


def test_list_tree_carries_size_and_modification_time_for_each_file(task_dir, monkeypatch):
    monkeypatch.setattr(path_helper, "use_object_storage", lambda: False)
    (task_dir / "note.md").write_text("# n")

    listing = UniversalFileHandler.list_tree(str(task_dir))

    entries = {entry["path"]: entry for entry in listing.entries}
    assert entries["note.md"]["size"] == 3
    assert isinstance(entries["note.md"]["modified_at"], float)


def test_list_tree_propagates_an_object_storage_listing_failure(task_dir, monkeypatch):
    monkeypatch.setattr(path_helper, "use_object_storage", lambda: True)
    monkeypatch.setattr(
        UniversalFileHandler, "_get_s3_service", staticmethod(lambda: _Storage(fail_listing=True))
    )

    with pytest.raises(RuntimeError, match="listing unavailable"):
        UniversalFileHandler.list_tree(str(task_dir))


def test_required_s3_sync_removes_the_local_file_when_the_upload_fails(task_dir, monkeypatch):
    target = task_dir / "slides_img" / "p1.png"
    monkeypatch.setattr(path_helper, "use_object_storage", lambda: True)
    monkeypatch.setattr(UniversalFileHandler, "upload_file", staticmethod(lambda *args, **kwargs: False))

    assert UniversalFileHandler.write_bytes(str(target), b"png", require_s3_sync=True) is False
    assert not target.exists()


def test_required_s3_sync_keeps_the_file_after_a_confirmed_upload(task_dir, monkeypatch):
    target = task_dir / "p1.png"
    monkeypatch.setattr(path_helper, "use_object_storage", lambda: True)
    monkeypatch.setattr(UniversalFileHandler, "upload_file", staticmethod(lambda *args, **kwargs: True))

    assert UniversalFileHandler.write_bytes(str(target), b"png", require_s3_sync=True) is True
    assert target.read_bytes() == b"png"


def test_default_write_stays_best_effort_when_the_upload_fails(task_dir, monkeypatch):
    target = task_dir / "p1.png"
    monkeypatch.setattr(UniversalFileHandler, "upload_file", staticmethod(lambda *args, **kwargs: False))

    assert UniversalFileHandler.write_bytes(str(target), b"png") is True
    assert target.read_bytes() == b"png"
