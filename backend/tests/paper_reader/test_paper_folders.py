"""Paper folder operations and REST routes on the real test database."""

from __future__ import annotations

import uuid
from contextlib import contextmanager

import pytest
from sqlalchemy import text

from app.core.config import settings
from app.core.db import engine
from app.paper_reader import folder_store
from tests.paper_reader.conftest import Learner

FOLDERS = "/api/paper_reader/folders"
NOTES_FOLDERS = "/api/html_notes/folders/"
COURSES = "/api/html_notes/courses/"
TRASH = "/api/html_notes/trash/"


@pytest.fixture(autouse=True)
def clean_paper_folders(learners):
    yield
    owners = {"a": learners[0].clerk_user_id, "b": learners[1].clerk_user_id}
    with engine.begin() as connection:
        connection.execute(text("DELETE FROM note_folders WHERE clerk_user_id IN (:a, :b)"), owners)


def _create(client, name: str = "Lectures", *, folder_id: str | None = None, course_id: str | None = None):
    return client.post(
        FOLDERS,
        json={"folder_id": folder_id or str(uuid.uuid4()), "name": name, "course_id": course_id},
    )


def _list(client) -> list[dict]:
    response = client.get(FOLDERS)
    assert response.status_code == 200, response.text
    return response.json()


def _course(client, name: str = "Operating Systems") -> str:
    response = client.post(COURSES, json={"name": name})
    assert response.status_code == 201, response.text
    return response.json()["id"]


def test_create_list_rename_collapse_reorder_delete_and_restore(learner: Learner):
    client = learner.client()
    first_id, second_id = str(uuid.uuid4()), str(uuid.uuid4())

    created = _create(client, "  Lectures  ", folder_id=first_id)
    assert created.status_code == 201, created.text
    first = created.json()
    assert first["id"] == first_id
    assert first["name"] == "Lectures"
    assert first["sort_order"] == 0
    assert first["is_collapsed"] is False
    assert first["course_id"] is None
    assert first["version"] == 1
    assert first["created_at"] and first["updated_at"]

    second = _create(client, "Papers", folder_id=second_id).json()
    assert second["sort_order"] == 1
    assert [folder["id"] for folder in _list(client)] == [first_id, second_id]

    renamed = client.patch(f"{FOLDERS}/{first_id}", json={"base_version": 1, "name": "  Reading  "})
    assert renamed.status_code == 200, renamed.text
    assert renamed.json()["name"] == "Reading"
    assert renamed.json()["version"] == 2

    collapsed = client.patch(f"{FOLDERS}/{first_id}", json={"base_version": 2, "is_collapsed": True})
    assert collapsed.status_code == 200, collapsed.text
    assert collapsed.json()["is_collapsed"] is True
    assert collapsed.json()["version"] == 2

    reordered = client.put(
        FOLDERS + "/order",
        json={
            "folders": [
                {"folder_id": second_id, "base_version": 1},
                {"folder_id": first_id, "base_version": 2},
            ]
        },
    )
    assert reordered.status_code == 200, reordered.text
    folders = reordered.json()
    assert [folder["id"] for folder in folders] == [second_id, first_id]
    assert [folder["sort_order"] for folder in folders] == [0, 1]
    assert [folder["version"] for folder in folders] == [2, 3]

    deleted = client.delete(f"{FOLDERS}/{second_id}", params={"base_version": 2})
    assert deleted.status_code == 200, deleted.text
    assert deleted.json() == {"success": True}
    assert [folder["id"] for folder in _list(client)] == [first_id]

    trash = client.get(TRASH).json()
    assert any(entry["kind"] == "paper_folder" and entry["id"] == second_id for entry in trash)
    restored = client.post(f"{TRASH}paper_folder/{second_id}/restore")
    assert restored.status_code == 200, restored.text
    assert {folder["id"] for folder in _list(client)} == {first_id, second_id}


def test_repeated_create_with_the_same_id_keeps_one_folder(learner: Learner, other_learner: Learner):
    client = learner.client()
    folder_id = str(uuid.uuid4())

    first = _create(client, "First", folder_id=folder_id)
    second = _create(client, "Second", folder_id=folder_id)

    assert first.status_code == 201
    assert second.status_code == 201
    assert second.json()["id"] == folder_id
    assert second.json()["name"] == "First"
    assert [folder["id"] for folder in _list(client)] == [folder_id]

    foreign = _create(other_learner.client(), "Mine", folder_id=folder_id)
    assert foreign.status_code == 409


def test_stale_rename_conflicts_and_repeating_a_rename_succeeds(learner: Learner):
    client = learner.client()
    folder_id = str(uuid.uuid4())
    assert _create(client, "Original", folder_id=folder_id).status_code == 201

    first = client.patch(f"{FOLDERS}/{folder_id}", json={"base_version": 1, "name": "Tab A"})
    assert first.status_code == 200
    stale = client.patch(f"{FOLDERS}/{folder_id}", json={"base_version": 1, "name": "Tab B"})
    assert stale.status_code == 409
    assert _list(client)[0]["name"] == "Tab A"

    retried = client.patch(f"{FOLDERS}/{folder_id}", json={"base_version": 1, "name": "Tab A"})
    assert retried.status_code == 200, retried.text
    assert retried.json()["name"] == "Tab A"
    assert retried.json()["version"] == 2


def test_reorder_with_one_stale_version_changes_nothing(learner: Learner):
    client = learner.client()
    first_id, second_id = str(uuid.uuid4()), str(uuid.uuid4())
    assert _create(client, "First", folder_id=first_id).status_code == 201
    assert _create(client, "Second", folder_id=second_id).status_code == 201

    stale = client.put(
        FOLDERS + "/order",
        json={
            "folders": [
                {"folder_id": second_id, "base_version": 1},
                {"folder_id": first_id, "base_version": 0},
            ]
        },
    )
    assert stale.status_code == 409
    folders = _list(client)
    assert [(folder["id"], folder["sort_order"], folder["version"]) for folder in folders] == [
        (first_id, 0, 1),
        (second_id, 1, 1),
    ]

    moved = client.put(
        FOLDERS + "/order",
        json={
            "folders": [
                {"folder_id": second_id, "base_version": 1},
                {"folder_id": first_id, "base_version": 1},
            ]
        },
    )
    assert moved.status_code == 200, moved.text
    retried = client.put(
        FOLDERS + "/order",
        json={
            "folders": [
                {"folder_id": second_id, "base_version": 1},
                {"folder_id": first_id, "base_version": 1},
            ]
        },
    )
    assert retried.status_code == 200, retried.text
    assert [folder["id"] for folder in retried.json()] == [second_id, first_id]
    assert [folder["version"] for folder in retried.json()] == [2, 2]


def test_other_users_folders_are_not_found_and_note_folders_stay_apart(
    learner: Learner, other_learner: Learner
):
    client = learner.client()
    other = other_learner.client()
    folder_id = str(uuid.uuid4())
    assert _create(client, "Mine", folder_id=folder_id).status_code == 201

    assert _list(other) == []
    assert other.patch(f"{FOLDERS}/{folder_id}", json={"base_version": 1, "name": "Taken"}).status_code == 404
    assert other.delete(f"{FOLDERS}/{folder_id}", params={"base_version": 1}).status_code == 404
    assert (
        other.put(
            FOLDERS + "/order",
            json={"folders": [{"folder_id": folder_id, "base_version": 1}]},
        ).status_code
        == 404
    )

    note_folder = client.post(NOTES_FOLDERS, json={"name": "Notes", "sort_order": 0})
    assert note_folder.status_code == 201, note_folder.text
    note_folder_id = note_folder.json()["id"]

    assert [folder["id"] for folder in _list(client)] == [folder_id]
    assert {folder["id"] for folder in client.get(NOTES_FOLDERS).json()} == {note_folder_id}
    assert client.patch(f"{FOLDERS}/{note_folder_id}", json={"base_version": 1, "name": "No"}).status_code == 404
    assert client.delete(f"{FOLDERS}/{note_folder_id}", params={"base_version": 1}).status_code == 404
    assert (
        client.put(
            FOLDERS + "/order",
            json={"folders": [{"folder_id": note_folder_id, "base_version": 1}]},
        ).status_code
        == 404
    )
    assert client.delete(f"{NOTES_FOLDERS}{folder_id}").status_code == 404


def test_folder_in_a_trashed_course_reads_as_uncategorized(learner: Learner):
    client = learner.client()
    course_id = _course(client)
    folder_id = str(uuid.uuid4())
    created = _create(client, "Coursed", folder_id=folder_id, course_id=course_id)
    assert created.status_code == 201, created.text
    assert created.json()["course_id"] == course_id
    assert _list(client)[0]["course_id"] == course_id

    assert client.delete(f"{COURSES}{course_id}").status_code == 200
    assert _list(client)[0]["course_id"] is None

    assert client.post(f"{TRASH}course/{course_id}/restore").status_code == 200
    assert _list(client)[0]["course_id"] == course_id


def test_invalid_ids_and_names_are_rejected(learner: Learner):
    client = learner.client()

    assert _create(client, "X", folder_id="not-a-uuid").status_code == 422
    assert _create(client, "   ").status_code == 422
    assert _create(client, "x" * 257).status_code == 422
    assert client.patch(f"{FOLDERS}/not-a-uuid", json={"base_version": 1, "name": "X"}).status_code == 422
    assert client.delete(f"{FOLDERS}/not-a-uuid", params={"base_version": 1}).status_code == 422
    assert (
        client.put(FOLDERS + "/order", json={"folders": [{"folder_id": "not-a-uuid", "base_version": 1}]}).status_code
        == 422
    )

    folder_id = str(uuid.uuid4())
    assert _create(client, "Valid", folder_id=folder_id).status_code == 201
    assert client.patch(f"{FOLDERS}/{folder_id}", json={"base_version": 1, "name": "  "}).status_code == 422
    assert _create(client, "Foreign course", course_id=str(uuid.uuid4())).status_code == 404
    assert client.get(FOLDERS).status_code == 200


ROW = {
    "id": "11111111-1111-4111-8111-111111111111",
    "clerk_user_id": "user_smoke",
    "name": "Lectures",
    "sort_order": 1,
    "is_collapsed": False,
    "course_id": None,
    "version": 3,
    "created_at": "2026-12-29T00:00:00+00:00",
    "updated_at": "2026-12-29T00:00:00+00:00",
}


class _FakeTransaction:
    def __init__(self, database):
        self.database = database

    def query(self, sql, parameters=None):
        self.database.calls.append((sql, parameters or {}))
        if "UPDATE note_folders" in sql:
            return [self.database.updated_row] if self.database.updated_row else []
        if "MAX(sort_order)" in sql:
            return [{"next_order": 2}]
        if "FOR UPDATE" in sql or "CAST(id AS text)" in sql:
            return [self.database.row] if self.database.row else []
        return list(self.database.rows)

    def execute(self, sql, parameters=None):
        self.database.calls.append((sql, parameters or {}))
        return 1


class _FakeDatabase:
    def __init__(self, rows):
        self.rows = rows
        self.row = rows[0] if rows else None
        self.updated_row = rows[0] if rows else None
        self.calls = []

    @contextmanager
    def transaction(self):
        yield _FakeTransaction(self)


def test_data_api_path_lists_creates_and_updates_with_shared_sql(monkeypatch):
    database = _FakeDatabase([ROW])
    monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "data_api")
    monkeypatch.setattr(folder_store, "_database", lambda: database)

    folders = folder_store.list_folders("user_smoke")
    assert [folder.id for folder in folders] == [ROW["id"]]
    assert folders[0].version == 3
    assert database.calls[0][1] == {"clerk_user_id": "user_smoke"}

    created = folder_store.create_folder("user_smoke", str(uuid.uuid4()), "  Lectures  ", None)
    assert created.id == ROW["id"]
    insert_sql, insert_parameters = next(call for call in database.calls if "INSERT INTO note_folders" in call[0])
    assert "CURRENT_TIMESTAMP" in insert_sql
    assert "'paper'" in insert_sql
    assert insert_parameters["sort_order"] == 2

    updated = folder_store.update_folder("user_smoke", ROW["id"], base_version=3, is_collapsed=True)
    assert updated.id == ROW["id"]
    update_sql, update_parameters = next(call for call in database.calls if "UPDATE note_folders" in call[0])
    assert "FOR UPDATE" in next(sql for sql, _ in database.calls if "SELECT" in sql and "FOR UPDATE" in sql)
    assert "CAST(id AS text)" in update_sql
    assert update_parameters["version"] == 3
