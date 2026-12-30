"""Behavioral tests for the Data API note-folder repository."""

from contextlib import contextmanager

from app.persistence import note_folders


class _FakeTransaction:
    def __init__(self, database):
        self.database = database

    def query(self, sql, parameters=None):
        self.database.calls.append((sql, parameters or {}))
        if "UPDATE note_folders" in sql:
            return [self.database.updated_row] if self.database.updated_row else []
        if "INSERT INTO note_folders" in sql:
            return [self.database.inserted_row]
        return list(self.database.rows)


class _FakeDatabase:
    def __init__(self, rows):
        self.rows = rows
        self.calls = []
        self.inserted_row = rows[0] if rows else None
        self.updated_row = rows[0] if rows else None

    @contextmanager
    def transaction(self):
        yield _FakeTransaction(self)


ROW = {
    "id": "folder-1",
    "clerk_user_id": "user_smoke",
    "name": "Lectures",
    "sort_order": 1,
    "is_collapsed": False,
    "created_at": "2026-08-18T00:00:00+00:00",
    "updated_at": "2026-08-18T00:00:00+00:00",
}


def test_list_folders_uses_data_api_repository(monkeypatch):
    database = _FakeDatabase([ROW])
    monkeypatch.setattr(note_folders, "_database", lambda: database)

    folders = note_folders.list_folders("user_smoke")

    assert len(folders) == 1
    assert folders[0].id == "folder-1"
    assert folders[0].name == "Lectures"
    assert database.calls[0][1] == {"clerk_user_id": "user_smoke"}


def test_create_folder_returns_row_and_trims_name(monkeypatch):
    database = _FakeDatabase([ROW])
    monkeypatch.setattr(note_folders, "_database", lambda: database)

    folder = note_folders.create_folder("user_smoke", "  Lectures  ", 2)

    assert folder.name == "Lectures"
    parameters = database.calls[0][1]
    assert parameters["clerk_user_id"] == "user_smoke"
    assert parameters["name"] == "Lectures"
    assert parameters["sort_order"] == 2


def test_update_folder_returns_none_when_not_found(monkeypatch):
    database = _FakeDatabase([])
    database.updated_row = None
    monkeypatch.setattr(note_folders, "_database", lambda: database)

    assert note_folders.update_folder("user_smoke", "missing") is None


def test_note_queries_only_read_and_update_note_folders(monkeypatch):
    database = _FakeDatabase([ROW])
    monkeypatch.setattr(note_folders, "_database", lambda: database)

    note_folders.list_folders("user_smoke")
    note_folders.update_folder("user_smoke", "folder-1", name="Renamed")

    list_sql = database.calls[0][0]
    update_sql = database.calls[1][0]
    assert "kind = 'note'" in list_sql
    assert "kind = 'note'" in update_sql


def test_create_folder_relies_on_the_note_kind_default(monkeypatch):
    database = _FakeDatabase([ROW])
    monkeypatch.setattr(note_folders, "_database", lambda: database)

    note_folders.create_folder("user_smoke", "Lectures")

    insert_sql, parameters = database.calls[0]
    assert "kind" not in insert_sql
    assert "version" not in insert_sql
    assert "kind" not in parameters
    assert "version" not in parameters
