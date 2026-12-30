"""Quota cleanup of account history under concurrent writes and storage failures."""

from collections.abc import Iterator
from datetime import UTC, datetime, timedelta
from unittest.mock import patch

import pytest

from app.auth.dependencies import CurrentUser
from app.kernel.artifacts import ReferenceArtifact, get_artifact_store
from app.kernel.checkpoints import undo_group
from app.kernel.history_usage import StoredFiles
from app.kernel.retention import run_retention
from app.notes import trash
from app.notes.trash_store import _transaction, get_trash_store
from app.shared.path_helper import UniversalFileHandler
from app.shared.s3_service import S3Service
from app.shared.user_paths import get_user_app_path
from tests.kernel.test_trash_item_files import _account, _conversation, _write


@pytest.fixture
def account() -> Iterator[tuple[str, str, str]]:
    with _account() as (username, clerk):
        workspace = f"users/{username}/tasks/week"
        try:
            yield username, clerk, workspace
        finally:
            store = get_artifact_store()
            store.delete_workspaces(store.list_workspaces_for_owner(username))


def test_active_recording_leaves_room_for_history_and_trash(account: tuple[str, str, str]) -> None:
    username, clerk, workspace = account
    store = get_artifact_store()
    _write(username, "tasks/week/recording.mp4", "x" * 4096)
    store.put_references(workspace, [ReferenceArtifact("source.recording", "a", "recording.mp4", status="staged")])
    store.put_text(workspace, "note.chapter", "a", "old")
    store.put_text(workspace, "note.chapter", "a", "current")
    _write(username, "tasks/removed/note.md", "trash")
    assert trash.trash_note(username, clerk, "removed")

    result = run_retention(username=username, clerk_user_id=clerk, quota_bytes=8)

    assert (result.pruned_versions, result.purged_trash, result.freed_bytes) == (0, 0, 0)
    assert result.remaining_bytes == 8


def test_shared_history_counts_once_and_stops_at_quota(account: tuple[str, str, str]) -> None:
    username, _, workspace = account
    store = get_artifact_store()
    for key in ("a", "b"):
        store.put_bytes(workspace, "test.blob", key, b"shared")
        store.put_bytes(workspace, "test.blob", key, b"head")
    store.put_bytes(workspace, "test.blob", "c", b"kept")
    store.put_bytes(workspace, "test.blob", "c", b"head")
    assert run_retention(username=username, workspace=workspace).remaining_bytes == 10

    result = run_retention(username=username, workspace=workspace, quota_bytes=4)

    assert (result.pruned_versions, result.pruned_op_records) == (2, 2)
    assert (result.freed_bytes, result.remaining_bytes) == (6, 4)
    assert len(store.history(workspace, "test.blob", "c")) == 2


@pytest.mark.parametrize("publish", [True, False], ids=["publish", "undo"])
def test_head_changed_during_measurement_keeps_its_content(
    account: tuple[str, str, str], publish: bool,
) -> None:
    username, _, workspace = account
    store = get_artifact_store()
    args = (workspace, "slides.page_analysis", "all_pages")
    original = {"page_001": {"summary": "original"}}
    candidate = {"page_001": {"summary": "candidate"}}
    first = store.put_json(*args, original)
    second = store.put_json(*args, candidate, status="staged" if publish else "accepted", group_id="edit")
    load = StoredFiles.load

    def concurrent_load(owner: str) -> StoredFiles:
        if publish:
            store.settle_staged(
                workspace, second.id, accept=True, validation_report={},
                expected_head_id=first.id, expected_head_sha256=(first.content_ref or {})["sha256"],
            )
        else:
            undo_group("edit", workspace=workspace)
        return load(owner)

    with patch.object(StoredFiles, "load", side_effect=concurrent_load) as measured:
        result = run_retention(username=username, workspace=workspace, quota_bytes=0)
    measured.assert_called_once_with(username)
    head = store.head(*args)
    assert head and head.version == (2 if publish else 3)
    assert store.read_json(head) == (candidate if publish else original)
    assert result.pruned_versions == result.pruned_op_records == (0 if publish else 1)
    assert result.freed_bytes == 0


def _trash_notes(username: str, clerk: str) -> None:
    for name in ("first", "second"):
        _write(username, f"tasks/{name}/note.md", "note")
        assert trash.trash_note(username, clerk, name)
    with _transaction() as tx:
        tx.execute(
            "UPDATE note_trash SET deleted_at = CURRENT_TIMESTAMP - INTERVAL '1 day' "
            "WHERE clerk_user_id = :user AND task_id = 'first'",
            {"user": clerk},
        )


def test_note_purge_credits_exclusive_chat_attachment(account: tuple[str, str, str]) -> None:
    username, clerk, _ = account
    _conversation(clerk, "own", note="first")
    _write(username, "chat_attachments/own/data.bin", "x" * 1024)
    _trash_notes(username, clerk)

    result = run_retention(username=username, clerk_user_id=clerk, quota_bytes=4)

    assert (result.purged_trash, result.freed_bytes, result.remaining_bytes) == (1, 1028, 4)
    assert [item.id for item in get_trash_store().list_items(clerk)] == ["second"]
    assert not StoredFiles.load(username).tree(get_user_app_path(username, "chat_attachments/own"))


@pytest.mark.parametrize("release_fails", [True, False])
def test_trashed_directory_includes_head_and_history_once(
    account: tuple[str, str, str], release_fails: bool,
) -> None:
    username, clerk, workspace = account
    store = get_artifact_store()
    store.put_text(
        workspace, "test.text", "a", "old", status="staged", created_at=datetime.now(UTC) - timedelta(hours=1)
    )
    store.put_text(workspace, "test.text", "a", "current")
    assert trash.trash_note(username, clerk, "week")
    result = run_retention(username=username, clerk_user_id=clerk, quota_bytes=10)
    assert result.remaining_bytes == 10
    assert result.pruned_versions == result.purged_trash == 0

    with (
        patch.object(store, "release_content", wraps=store.release_content) as release,
        patch.object(StoredFiles, "load", wraps=StoredFiles.load) as measure,
    ):
        if release_fails:
            release.side_effect = OSError("release failed")
        result = run_retention(username=username, clerk_user_id=clerk, quota_bytes=7)
        release.assert_called_once()
    assert result.pruned_versions == 1
    if release_fails:
        assert measure.call_count == 3
        assert (result.purged_trash, result.freed_bytes, result.remaining_bytes) == (1, 10, 0)
    else:
        measure.assert_called_once_with(username)
        assert (result.purged_trash, result.freed_bytes, result.remaining_bytes) == (0, 3, 7)


@pytest.mark.parametrize("remeasure_fails", [False, True])
def test_partial_version_release_keeps_trashed_note(
    account: tuple[str, str, str], remeasure_fails: bool, monkeypatch: pytest.MonkeyPatch,
) -> None:
    username, clerk, workspace = account
    store = get_artifact_store()
    args = (workspace, "note.final", "note")
    old = store.put_text(*args, "old", status="staged", created_at=datetime.now(UTC) - timedelta(hours=1))
    head = store.put_text(*args, "current")
    _write(username, "tasks/week/note.md", "current")
    assert trash.trash_note(username, clerk, "week")
    assert old.content_ref
    legacy_key = f"{username}/tasks/week/{old.content_ref['path']}"
    delete = S3Service.delete_file
    disconnected = False

    def disconnect_once(
        storage: S3Service, key: str, bucket_name: str | None = None, *, missing_ok: bool = False,
    ) -> bool:
        nonlocal disconnected
        if key == legacy_key and not disconnected:
            disconnected = True
            raise ConnectionResetError("legacy key deletion disconnected")
        return delete(storage, key, bucket_name, missing_ok=missing_ok)

    monkeypatch.setattr(S3Service, "delete_file", disconnect_once)
    load = StoredFiles.load
    with patch.object(StoredFiles, "load", wraps=load) as measure:
        if remeasure_fails:
            measure.side_effect = [load(username), OSError("inventory unavailable")]
        result = run_retention(username=username, clerk_user_id=clerk, quota_bytes=15)

    assert disconnected
    assert (result.pruned_versions, result.pruned_op_records, result.purged_trash) == (1, 1, 0)
    assert measure.call_count == 2
    assert (result.freed_bytes, result.remaining_bytes) == ((0, None) if remeasure_fails else (3, 14))
    assert store.history(*args) == [head]
    assert [item.id for item in get_trash_store().list_items(clerk)] == ["week"]
    assert trash.restore(CurrentUser(clerk_user_id=clerk, username=username, role="user"), "note", "week")
    assert UniversalFileHandler.read_file(get_user_app_path(username, "tasks/week/note.md"), strict=True) == "current"
    assert store.read_text(head) == "current"


@pytest.mark.parametrize("failure", ["load", "item_files", "remeasure", "purge_one"])
def test_failed_measurement_keeps_age_cleanup_and_stops_quota(
    account: tuple[str, str, str], failure: str,
) -> None:
    username, clerk, workspace = account
    store = get_artifact_store()
    store.put_text(
        workspace, "test.text", "a", "expired", status="staged", created_at=datetime.now(UTC) - timedelta(days=8)
    )
    _trash_notes(username, clerk)
    error = RuntimeError("incomplete storage")
    if failure == "remeasure":
        fault = patch.object(StoredFiles, "load", side_effect=[StoredFiles.load(username), error])
    elif failure == "load":
        fault = patch.object(StoredFiles, "load", side_effect=error)
    else:
        fault = patch.object(trash, failure, side_effect=error)
    with fault:
        result = run_retention(username=username, clerk_user_id=clerk, quota_bytes=0)
    assert (result.pruned_versions, result.pruned_op_records) == (1, 1)
    assert result.remaining_bytes is None
    assert result.purged_trash == (1 if failure == "remeasure" else 0)
    assert len(get_trash_store().list_items(clerk)) == 2 - result.purged_trash


def test_head_sharing_and_projection_quota(account: tuple[str, str, str]) -> None:
    username, _, workspace = account
    store = get_artifact_store()
    store.put_bytes(workspace, "test.blob", "a", b"shared")
    store.put_bytes(workspace, "test.blob", "a", b"current")
    head = store.put_bytes(workspace, "test.blob", "b", b"shared")
    _write(username, "tasks/week/frames/one.jpg", "frame")
    store.put_bytes(
        workspace, "recording.frame", "one", b"image", metadata={"file": "frames/one.jpg"}, status="staged"
    )

    result = run_retention(username=username, workspace=workspace, quota_bytes=10)
    assert (result.pruned_versions, result.remaining_bytes) == (0, 10)
    result = run_retention(username=username, workspace=workspace, quota_bytes=9)
    assert (result.freed_bytes, result.remaining_bytes) == (10, 0)
    assert store.read_bytes(head) == b"shared"


def test_concurrent_purge_remeasures_even_if_item_already_gone(account: tuple[str, str, str]) -> None:
    username, clerk, _ = account
    _trash_notes(username, clerk)
    purge = trash.purge_one

    def concurrent_purge(owner_id: str, owner: str, kind: str, item_id: str) -> bool:
        assert purge(owner_id, owner, kind, item_id)
        return False

    with patch.object(trash, "purge_one", side_effect=concurrent_purge) as purged:
        result = run_retention(username=username, clerk_user_id=clerk, quota_bytes=4)
    purged.assert_called_once_with(clerk, username, "note", "first")
    assert (result.purged_trash, result.freed_bytes, result.remaining_bytes) == (0, 4, 4)
