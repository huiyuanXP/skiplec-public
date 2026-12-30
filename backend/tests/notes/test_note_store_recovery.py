"""Recovery behavior around the note write order: version, body, history and projection."""

from __future__ import annotations

from contextlib import nullcontext
from datetime import UTC, datetime, timedelta
from io import BytesIO

import pytest
from botocore.exceptions import ClientError

from app.kernel.artifacts import OpContext, get_artifact_store, workspace_for_task_folder, write_context
from app.kernel.checkpoints import rewind_checkpoint, undo_group
from app.notes import note_helpers, note_store
from app.notes.note_store import NoteVersionConflict, NoteWriteError

NOW = datetime(2026, 11, 1, 8, 30, 0, tzinfo=UTC)


@pytest.fixture
def store(tmp_path, monkeypatch):
    monkeypatch.setattr(note_helpers, "_use_object_storage", lambda: False)
    monkeypatch.setattr(note_helpers, "resolve_user_task_folder", lambda *args: str(tmp_path))
    monkeypatch.setattr(note_store, "named_lock", lambda _name, timeout=None: nullcontext())
    return tmp_path


def _save(content: str, *, source: str = "edit", now: datetime = NOW, **kwargs):
    return note_store.save_note("owner", "task-1", content, source=source, now=now, **kwargs)


def _state(store) -> tuple[str | None, int]:
    return (
        note_helpers._read_file_content("owner", "task-1", "note.md"),
        note_helpers._get_note_version("owner", "task-1"),
    )


def _snapshots(store) -> list[str]:
    return [
        note_store.read_snapshot("owner", "task-1", version.id).content
        for version in note_store.list_snapshots("owner", "task-1")
    ]


def _md_files(store) -> list[str]:
    return sorted(path.name for path in store.glob("*.md"))


def _fail_once(monkeypatch, target, name: str, error: type[Exception]):
    real = getattr(target, name)
    state = {"failed": False}

    def wrapped(*args, **kwargs):
        if not state["failed"]:
            state["failed"] = True
            raise error("injected failure")
        return real(*args, **kwargs)

    monkeypatch.setattr(target, name, wrapped)


def test_failed_restore_keeps_body_and_version_and_next_save_keeps_history(store, monkeypatch):
    _save("# A", source="import", now=NOW)
    _save("# AB", source="replace", now=NOW + timedelta(seconds=1))
    old = note_store.list_snapshots("owner", "task-1")[0]

    _fail_once(monkeypatch, note_helpers, "_set_note_version", OSError)
    with pytest.raises(OSError):
        note_store.restore_snapshot("owner", "task-1", old.id, expected_version=2, now=NOW + timedelta(seconds=2))

    assert _state(store) == ("# AB", 2)
    _save("# AC", source="edit", now=NOW + timedelta(seconds=3), expected_version=2)
    assert "# AB" in _snapshots(store)


def test_killed_restore_leaves_old_head_recoverable_after_next_edit(store):
    _save("# A", source="import", now=NOW)
    _save("# AB", source="edit", now=NOW + timedelta(seconds=1))
    # A killed restore wrote the old body and advanced the version before its checkpoint.
    (store / "note.md").write_text("# A", encoding="utf-8")
    note_helpers._set_note_version("owner", "task-1", 3)

    _save("# AC", source="edit", now=NOW + timedelta(seconds=2), expected_version=3)

    assert _state(store) == ("# AC", 4)
    assert "# AB" in _snapshots(store)


@pytest.mark.parametrize(
    ("stage", "error", "target", "name"),
    [
        ("version", OSError, note_helpers, "_set_note_version"),
        ("content", NoteWriteError, note_store, "_write_note_content"),
        ("checkpoint", RuntimeError, note_store, "record_note_final"),
    ],
)
def test_failed_edit_restores_body_and_version_for_retry(store, monkeypatch, stage, error, target, name):
    _save("# A", source="import", now=NOW)
    _fail_once(monkeypatch, target, name, error)

    with pytest.raises((OSError, NoteWriteError)):
        _save("# B", source="edit", now=NOW + timedelta(seconds=1), expected_version=1)

    assert _state(store) == ("# A", 1)
    saved = _save("# B", source="edit", now=NOW + timedelta(seconds=2), expected_version=1)
    assert saved.version == 2
    assert _state(store) == ("# B", 2)


def test_retry_of_killed_save_with_same_content_succeeds_and_fills_checkpoint(store):
    _save("# A", source="import", now=NOW)
    (store / "note.md").write_text("# AB", encoding="utf-8")
    note_helpers._set_note_version("owner", "task-1", 2)

    saved = _save("# AB", source="edit", now=NOW + timedelta(seconds=1), expected_version=1)

    assert saved.version == 2
    workspace = workspace_for_task_folder(str(store))
    head = get_artifact_store().head(workspace, "note.final", "note")
    assert head is not None and get_artifact_store().read_text(head) == "# AB"
    assert _state(store) == ("# AB", 2)


def test_retry_of_killed_save_with_different_content_conflicts(store):
    _save("# A", source="import", now=NOW)
    (store / "note.md").write_text("# AB", encoding="utf-8")
    note_helpers._set_note_version("owner", "task-1", 2)

    with pytest.raises(NoteVersionConflict) as error:
        _save("# AC", source="edit", now=NOW + timedelta(seconds=1), expected_version=1)

    assert error.value.server_version == 2
    assert _state(store) == ("# AB", 2)


def test_retry_of_killed_rename_finishes_checkpoint_and_cleanup(store):
    _save("# A", source="import", now=NOW)
    (store / "B.md").write_text("# B", encoding="utf-8")
    note_helpers._set_note_version("owner", "task-1", 2)

    saved = _save(
        "# B",
        source="rename",
        now=NOW + timedelta(seconds=1),
        file_name="B.md",
        expected_file_name="note.md",
        remove_file_names=("note.md",),
        expected_version=1,
    )

    assert saved.version == 2
    assert _md_files(store) == ["B.md"]
    assert note_helpers._read_file_content("owner", "task-1", "B.md") == "# B"
    assert note_helpers._get_note_version("owner", "task-1") == 2


def test_undo_version_failure_retry_advances_version_for_old_pages(store, monkeypatch):
    _save("# A", source="import", now=NOW)
    with write_context(OpContext("user", "owner", group_id="edit-group")):
        _save("# AB", source="edit", now=NOW + timedelta(seconds=1))
    workspace = workspace_for_task_folder(str(store))

    _fail_once(monkeypatch, note_helpers, "_set_note_version", OSError)
    with pytest.raises(OSError):
        undo_group("edit-group", workspace=workspace)

    undo_group("edit-group", workspace=workspace)
    assert _state(store) == ("# A", 3)
    with pytest.raises(NoteVersionConflict) as error:
        _save("# stale", source="edit", now=NOW + timedelta(seconds=2), expected_version=2)
    assert error.value.server_version == 3
    assert _state(store) == ("# A", 3)


def test_undo_after_rename_keeps_one_file_and_rewind_restores_renamed_body(store):
    _save("# A\n\nbody", source="import", now=NOW)
    with write_context(OpContext("user", "owner", group_id="rename-group")):
        _save(
            "# B\n\nbody",
            source="rename",
            now=NOW + timedelta(seconds=1),
            file_name="B.md",
            expected_file_name="note.md",
            remove_file_names=("note.md",),
        )
    workspace = workspace_for_task_folder(str(store))
    rename_checkpoint = get_artifact_store().list_group_checkpoints(workspace, "rename-group")[0]

    undo_group("rename-group", workspace=workspace)

    assert _md_files(store) == ["note.md"]
    assert note_store.read_current_note("owner", "task-1").content == "# A\n\nbody"

    rewind_checkpoint(rename_checkpoint.id, workspace=workspace)

    assert _md_files(store) == ["B.md"]
    assert note_store.read_current_note("owner", "task-1").content == "# B\n\nbody"


def test_restore_snapshot_after_rename_keeps_one_file(store):
    _save("# A\n\nbody", source="import", now=NOW)
    _save(
        "# B\n\nbody",
        source="rename",
        now=NOW + timedelta(seconds=1),
        file_name="B.md",
        expected_file_name="note.md",
        remove_file_names=("note.md",),
    )
    old = note_store.list_snapshots("owner", "task-1")[0]

    note_store.restore_snapshot("owner", "task-1", old.id, expected_version=2, now=NOW + timedelta(seconds=2))

    assert _md_files(store) == ["B.md"]
    assert note_helpers._read_file_content("owner", "task-1", "B.md") == "# A\n\nbody"


def test_projection_records_unregistered_body_before_undo_replaces_it(store):
    _save("# A", source="import", now=NOW)
    with write_context(OpContext("user", "owner", group_id="edit-group")):
        _save("# AB", source="edit", now=NOW + timedelta(seconds=1))
    (store / "note.md").write_text("# unregistered", encoding="utf-8")
    workspace = workspace_for_task_folder(str(store))

    undo_group("edit-group", workspace=workspace)

    assert "# unregistered" in _snapshots(store)
    assert _state(store)[0] == "# A"


def test_old_file_cleanup_failure_keeps_new_body_and_checkpoint(store, monkeypatch):
    _save("# A", source="import", now=NOW)
    real_delete = note_helpers._delete_note_file
    failed = {"done": False}

    def delete(username, task_id, file_name, **kwargs):
        if file_name == "note.md" and kwargs.get("strict") and not failed["done"]:
            failed["done"] = True
            raise OSError("delete failed")
        return real_delete(username, task_id, file_name, **kwargs)

    monkeypatch.setattr(note_helpers, "_delete_note_file", delete)
    with pytest.raises(OSError):
        _save(
            "# B",
            source="rename",
            now=NOW + timedelta(seconds=1),
            file_name="B.md",
            expected_file_name="note.md",
            remove_file_names=("note.md",),
        )

    workspace = workspace_for_task_folder(str(store))
    head = get_artifact_store().head(workspace, "note.final", "note")
    assert head is not None and get_artifact_store().read_text(head) == "# B"
    assert (store / "B.md").read_text(encoding="utf-8") == "# B"
    assert note_helpers._get_note_version("owner", "task-1") == 2


def test_before_replace_content_is_recorded_once_for_generate(store, monkeypatch):
    monkeypatch.setattr(
        note_store,
        "_acceptance_for_generated_note",
        lambda *_args, **_kwargs: {"passed": True, "issues": [], "issue_count": 0, "metrics": {}},
    )
    _save("# base", source="import", now=NOW)
    _save(
        "# gen",
        source="generate",
        now=NOW + timedelta(seconds=1),
        before_replace_content="# typed",
    )
    _save(
        "# gen 2",
        source="generate",
        now=NOW + timedelta(seconds=302),
        before_replace_content="# typed",
    )

    assert _snapshots(store).count("# typed") == 1


def test_replace_retry_records_unsaved_before_replace_draft(store):
    _save("abc", source="import", now=NOW)
    _save("ABC", source="edit", now=NOW + timedelta(seconds=1))
    workspace = workspace_for_task_folder(str(store))
    head_before = get_artifact_store().head(workspace, "note.final", "note")

    saved = _save(
        "ABC",
        source="replace",
        now=NOW + timedelta(seconds=2),
        expected_version=1,
        before_replace_content="acb",
    )

    assert saved.version == 2
    assert _state(store) == ("ABC", 2)
    assert _snapshots(store).count("acb") == 1
    head_after = get_artifact_store().head(workspace, "note.final", "note")
    assert head_before is not None and head_after is not None
    assert head_after.id == head_before.id


def test_lost_receipt_retry_records_before_replace_draft_once(store):
    _save("abc", source="import", now=NOW)
    first = _save(
        "ABC",
        source="replace",
        now=NOW + timedelta(seconds=1),
        expected_version=1,
        before_replace_content="acb",
    )
    retried = _save(
        "ABC",
        source="replace",
        now=NOW + timedelta(seconds=2),
        expected_version=1,
        before_replace_content="acb",
    )

    assert (first.version, retried.version) == (2, 2)
    assert _state(store) == ("ABC", 2)
    assert _snapshots(store).count("acb") == 1


def test_killed_replace_save_retry_records_draft_and_body(store):
    _save("abc", source="import", now=NOW)
    (store / "note.md").write_text("ABC", encoding="utf-8")
    note_helpers._set_note_version("owner", "task-1", 2)

    saved = _save(
        "ABC",
        source="replace",
        now=NOW + timedelta(seconds=1),
        resume_from_version=1,
        before_replace_content="acb",
    )

    workspace = workspace_for_task_folder(str(store))
    head = get_artifact_store().head(workspace, "note.final", "note")
    assert saved.version == 2
    assert _state(store) == ("ABC", 2)
    assert head is not None and get_artifact_store().read_text(head) == "ABC"
    assert _snapshots(store).count("acb") == 1


def test_failed_before_replace_draft_registration_fails_the_retry(store, monkeypatch):
    _save("abc", source="import", now=NOW)
    _save("ABC", source="edit", now=NOW + timedelta(seconds=1))
    workspace = workspace_for_task_folder(str(store))
    head_before = get_artifact_store().head(workspace, "note.final", "note")

    _fail_once(monkeypatch, note_store, "record_note_final", RuntimeError)
    with pytest.raises(RuntimeError):
        _save(
            "ABC",
            source="replace",
            now=NOW + timedelta(seconds=2),
            expected_version=1,
            before_replace_content="acb",
        )

    assert _state(store) == ("ABC", 2)
    assert "acb" not in _snapshots(store)
    head_after = get_artifact_store().head(workspace, "note.final", "note")
    assert head_before is not None and head_after is not None
    assert head_after.id == head_before.id


def test_generate_without_file_name_records_acceptance(store, monkeypatch):
    monkeypatch.setattr(
        note_store,
        "_acceptance_for_generated_note",
        lambda *_args, **_kwargs: {"passed": True, "issues": [], "issue_count": 0, "metrics": {}},
    )
    _save("# Topic\n\nBody\n", source="generate", now=NOW)

    workspace = workspace_for_task_folder(str(store))
    head = get_artifact_store().head(workspace, "note.final", "note")
    assert head is not None
    assert head.producer == "user:generate"
    assert head.validation_report["acceptance"]["passed"] is True


def test_object_storage_version_failure_compensates_body_and_version(data_tmp_path, monkeypatch):
    storage_state: dict[str, bytes] = {}

    class FakeClient:
        def get_object(self, Bucket, Key):
            if Key not in storage_state:
                raise ClientError({"Error": {"Code": "NoSuchKey"}}, "GetObject")
            return {"Body": BytesIO(storage_state[Key])}

        def put_object(self, Bucket, Key, Body, **kwargs):
            storage_state[Key] = bytes(Body)
            return {}

        def delete_object(self, Bucket, Key):
            storage_state.pop(Key, None)
            return {}

    class FakeStorage:
        bucket_name = "notes"

        def __init__(self):
            self.s3_client = FakeClient()

        def list_files_strict(self, prefix=""):
            return [
                {"name": key, "size": len(body), "last_modified": NOW}
                for key, body in storage_state.items()
                if key.startswith(prefix)
            ]

        def upload_file(self, local_file_path, destination_key, bucket_name=None, content_type=None):
            with open(local_file_path, "rb") as source:
                storage_state[destination_key] = source.read()
            return True

        def delete_file(self, key, missing_ok=False):
            storage_state.pop(key, None)
            return True

    import app.shared.s3_service as s3_module

    storage = FakeStorage()
    monkeypatch.setattr(note_helpers, "_use_object_storage", lambda: True)
    monkeypatch.setattr(note_helpers, "S3Service", lambda: storage)
    monkeypatch.setattr(s3_module, "S3Service", lambda: storage)
    monkeypatch.setattr("app.shared.path_helper.use_object_storage", lambda: True)
    monkeypatch.setattr(note_store, "named_lock", lambda _name, timeout=None: nullcontext())

    username = data_tmp_path.parent.name
    note_key = f"users/{username}/tasks/task-1/note.md"
    version_key = f"users/{username}/tasks/task-1/.note_version"
    note_store.save_note(username, "task-1", "# A", source="import", now=NOW)

    _fail_once(monkeypatch, note_helpers, "_set_note_version", OSError)
    with pytest.raises(OSError):
        note_store.save_note(username, "task-1", "# B", source="edit", now=NOW + timedelta(seconds=1))

    assert storage_state[note_key] == b"# A"
    assert storage_state[version_key] == b"1"

    saved = note_store.save_note(username, "task-1", "# B", source="edit", now=NOW + timedelta(seconds=2))
    assert saved.version == 2
    assert storage_state[note_key] == b"# B"
    assert storage_state[version_key] == b"2"
