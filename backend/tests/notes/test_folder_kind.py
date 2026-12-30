"""Note-folder routes and shared-folder lookup ignore `note_folders` rows whose kind is 'paper'."""

from __future__ import annotations

import uuid

from sqlmodel import Session

from app.core.db import engine
from app.core.db_models import NoteFolder
from app.notes.share_helpers import SHARED_FOLDER_NAME, ensure_shared_folder
from app.persistence import note_folders as data_api_folders
from tests.notes.test_course_routes import BOTH_BACKENDS
from tests.notes.test_course_routes import harness as harness
from tests.notes.test_course_routes import scratch_database as scratch_database


def _insert_paper_folder(harness, scratch_database, user: str, name: str = "Thesis") -> str:
    folder_id = str(uuid.uuid4())
    if harness.kind == "sqlalchemy":
        with Session(engine) as session:
            session.add(NoteFolder(id=folder_id, clerk_user_id=user, name=name, kind="paper"))
            session.commit()
        return folder_id
    with scratch_database.transaction() as transaction:
        transaction.execute(
            """INSERT INTO note_folders (id, clerk_user_id, name, sort_order, is_collapsed, kind)
               VALUES (CAST(:id AS uuid), :user, :name, 0, FALSE, 'paper')""",
            {"id": folder_id, "user": user, "name": name},
        )
    return folder_id


@BOTH_BACKENDS
def test_paper_folders_are_invisible_to_note_folder_operations(harness, scratch_database):
    alice = harness.alice
    paper_id = _insert_paper_folder(harness, scratch_database, alice)
    note = harness.call(alice, "POST", "/folders/", json={"name": "Notes"}).json()

    folders = harness.call(alice, "GET", "/folders/").json()
    assert [folder["id"] for folder in folders] == [note["id"]]

    renamed = harness.call(alice, "PATCH", f"/folders/{paper_id}", json={"name": "Renamed"})
    assert renamed.status_code == 404

    moved = harness.call(alice, "PATCH", "/task/note-1/folder", json={"folder_id": paper_id})
    assert moved.status_code == 404

    course = harness.create_course(alice, "Course")
    assigned = harness.call(alice, "PATCH", f"/folders/{paper_id}/course", json={"course_id": course["id"]})
    assert assigned.status_code == 404


@BOTH_BACKENDS
def test_shared_folder_does_not_reuse_a_paper_folder_with_the_same_name(harness, scratch_database):
    alice = harness.alice
    paper_id = _insert_paper_folder(harness, scratch_database, alice, SHARED_FOLDER_NAME)

    if harness.kind == "data_api":
        assert [folder.id for folder in data_api_folders.list_folders(alice)] == []
        shared = data_api_folders.create_folder(alice, SHARED_FOLDER_NAME)
        assert shared.id != paper_id
        assert [folder.id for folder in data_api_folders.list_folders(alice)] == [shared.id]
        return

    with Session(engine) as session:
        shared = ensure_shared_folder(session, alice)
        session.commit()
        shared_id, shared_kind = shared.id, shared.kind
    assert shared_id != paper_id
    assert shared_kind == "note"
