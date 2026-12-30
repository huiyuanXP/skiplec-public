"""Paper folder trash: the `paper_folder` kind manages `note_folders` rows with `kind='paper'`."""

from __future__ import annotations

import uuid

from app.auth.dependencies import CurrentUser
from app.kernel.history_usage import StoredFiles
from app.kernel.trash_registry import get_trash_kind, get_trash_purge_handler, trash_kind_names
from app.notes import trash, trash_store
from tests.notes.test_trash import BOTH_BACKENDS
from tests.notes.test_trash import harness as harness
from tests.notes.test_trash import scratch_database as scratch_database


def _insert_folder(user: str, name: str, *, kind: str) -> str:
    folder_id = str(uuid.uuid4())
    with trash_store._transaction() as tx:
        tx.execute(
            """INSERT INTO note_folders
                (id, clerk_user_id, name, sort_order, is_collapsed, kind, created_at, updated_at)
            VALUES (:id, :clerk_user_id, :name, 0, FALSE, :kind, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)""",
            {"id": folder_id, "clerk_user_id": user, "name": name, "kind": kind},
        )
    return folder_id


def test_builtin_paper_folder_kind_shares_note_folders_with_its_own_value():
    folder = get_trash_kind("folder")
    paper_folder = get_trash_kind("paper_folder")

    assert "paper_folder" in trash_kind_names()
    assert folder is not None and (folder.table, folder.kind_value) == ("note_folders", "note")
    assert paper_folder is not None and (paper_folder.table, paper_folder.kind_value) == ("note_folders", "paper")
    assert get_trash_purge_handler("paper_folder") is not None
    assert trash.item_files(StoredFiles({}, object_storage=False), "nobody", "nobody", "paper_folder", "00000000") == {}


@BOTH_BACKENDS
def test_paper_folder_trash_lifecycle(harness):
    alice = harness.alice
    folder_id = _insert_folder(alice, "Paper Week 1", kind="paper")

    assert trash.trash_container(alice, "paper_folder", folder_id)
    assert trash_store.get_trash_store().snapshot(alice).folder_ids == frozenset({folder_id})
    entries = harness.trash_list(alice)
    assert [(entry["kind"], entry["id"], entry["name"]) for entry in entries] == [
        ("paper_folder", folder_id, "Paper Week 1")
    ]
    assert not trash.trash_container(alice, "folder", folder_id)
    assert harness.call(alice, "POST", f"/trash/folder/{folder_id}/restore").status_code == 404
    assert harness.call(alice, "DELETE", f"/trash/folder/{folder_id}").status_code == 404

    assert harness.call(alice, "POST", f"/trash/paper_folder/{folder_id}/restore").status_code == 200
    assert harness.row_exists("note_folders", folder_id)
    assert harness.trash_list(alice) == []

    # The notes folder route only sees kind='note' rows.
    assert harness.call(alice, "DELETE", f"/folders/{folder_id}").status_code == 404

    assert trash.trash_container(alice, "paper_folder", folder_id)
    assert harness.call(alice, "DELETE", f"/trash/paper_folder/{folder_id}").status_code == 200
    assert not harness.row_exists("note_folders", folder_id)


def test_note_folder_and_paper_folder_kinds_skip_each_others_rows(harness):
    alice = harness.alice
    note_folder_id = _insert_folder(alice, "Note Folder", kind="note")
    paper_folder_id = _insert_folder(alice, "Paper Folder", kind="paper")

    assert not trash.trash_container(alice, "folder", paper_folder_id)
    assert not trash.trash_container(alice, "paper_folder", note_folder_id)
    assert not trash_store.get_trash_store().is_trashed(alice, "folder", paper_folder_id)
    assert not trash_store.get_trash_store().is_trashed(alice, "paper_folder", note_folder_id)

    assert trash.trash_container(alice, "folder", note_folder_id)
    assert trash.trash_container(alice, "paper_folder", paper_folder_id)
    user = CurrentUser(clerk_user_id=alice, username=alice, role="user")
    assert not trash.restore(user, "folder", paper_folder_id)
    assert not trash.restore(user, "paper_folder", note_folder_id)
    assert not trash.purge_item(user, "folder", paper_folder_id)
    assert not trash.purge_item(user, "paper_folder", note_folder_id)
    assert harness.trash_ids(alice) == {("folder", note_folder_id), ("paper_folder", paper_folder_id)}

    assert harness.call(alice, "POST", f"/trash/folder/{note_folder_id}/restore").status_code == 200
    assert harness.call(alice, "POST", f"/trash/paper_folder/{paper_folder_id}/restore").status_code == 200
    assert not trash_store.get_trash_store().is_trashed(alice, "folder", paper_folder_id)
    assert not trash_store.get_trash_store().is_trashed(alice, "paper_folder", note_folder_id)
    assert harness.trash_list(alice) == []


def test_empty_trash_and_expired_purge_remove_paper_folders(harness):
    alice = harness.alice
    expired_id = _insert_folder(alice, "Expired", kind="paper")
    fresh_id = _insert_folder(alice, "Fresh", kind="paper")
    note_id = _insert_folder(alice, "Note Folder", kind="note")
    assert trash.trash_container(alice, "paper_folder", expired_id)
    assert trash.trash_container(alice, "paper_folder", fresh_id)
    assert trash.trash_container(alice, "folder", note_id)
    harness.age("note_folders", expired_id, 8)

    outcome = trash.purge_expired(alice)

    assert outcome.purged == 1
    assert outcome.failed == 0
    assert not harness.row_exists("note_folders", expired_id)
    assert harness.row_exists("note_folders", fresh_id)
    assert harness.trash_ids(alice) == {("paper_folder", fresh_id), ("folder", note_id)}

    emptied = harness.call(alice, "DELETE", "/trash/")

    assert emptied.status_code == 200
    assert emptied.json()["purged"] == 2
    assert not harness.row_exists("note_folders", fresh_id)
    assert not harness.row_exists("note_folders", note_id)


@BOTH_BACKENDS
def test_other_users_paper_folder_cannot_be_trashed_restored_or_purged(harness):
    alice, bob = harness.alice, harness.bob
    folder_id = _insert_folder(alice, "Mine", kind="paper")

    assert not trash.trash_container(bob, "paper_folder", folder_id)
    assert trash.trash_container(alice, "paper_folder", folder_id)
    assert harness.call(bob, "POST", f"/trash/paper_folder/{folder_id}/restore").status_code == 404
    assert harness.call(bob, "DELETE", f"/trash/paper_folder/{folder_id}").status_code == 404
    assert harness.trash_list(bob) == []
    assert harness.trash_ids(alice) == {("paper_folder", folder_id)}
    assert trash_store.get_trash_store().is_trashed(alice, "paper_folder", folder_id)
