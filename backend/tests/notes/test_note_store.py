"""Note artifact version history and the unified save behavior at the storage-module seam."""

from __future__ import annotations

import hashlib
import os
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager, nullcontext
from datetime import UTC, datetime, timedelta
from io import BytesIO
from unittest.mock import MagicMock

import pytest
from botocore.exceptions import ClientError

from app.core.config import settings
from app.kernel.artifacts import get_artifact_store, workspace_for_task_folder
from app.kernel.retention import run_retention
from app.notes import note_helpers, note_store
from app.notes.note_history import MIGRATION_NAME, migrate_legacy_note_history
from app.notes.note_store import NoteVersionConflict

NOW = datetime(2026, 11, 1, 8, 30, 0, tzinfo=UTC)


@pytest.fixture
def store(tmp_path, monkeypatch):
    monkeypatch.setattr(note_helpers, "_use_object_storage", lambda: False)
    monkeypatch.setattr(note_helpers, "resolve_user_task_folder", lambda *args: str(tmp_path))
    monkeypatch.setattr(note_store, "named_lock", lambda _name, timeout=None: nullcontext())
    return tmp_path


def _save(content: str, *, source: str = "edit", now: datetime = NOW, **kwargs):
    return note_store.save_note("owner", "task-1", content, source=source, now=now, **kwargs)


def _contents(store_dir, username: str = "owner", task_id: str = "task-1") -> list[str]:
    return [
        note_store.read_snapshot(username, task_id, version.id).content
        for version in note_store.list_snapshots(username, task_id)
    ]


def test_every_save_records_a_note_final_checkpoint(store):
    _save("# v1", source="import", now=NOW)
    _save("# v2", source="edit", now=NOW + timedelta(seconds=301))
    _save("# v3", source="edit", now=NOW + timedelta(seconds=602))
    _save("# v4", source="edit", now=NOW + timedelta(seconds=903))

    versions = note_store.list_snapshots("owner", "task-1")

    assert [v.source for v in versions] == ["edit", "edit", "import"]
    assert _contents(store) == ["# v3", "# v2", "# v1"]
    assert note_helpers._get_note_version("owner", "task-1") == 4
    assert not (store / "note_history").exists()


def test_consecutive_user_edits_within_five_minutes_merge_into_one_version(store):
    _save("# v1", source="import", now=NOW)
    _save("# v2", source="edit", now=NOW + timedelta(seconds=10))
    _save("# v3", source="edit", now=NOW + timedelta(seconds=20))
    workspace = workspace_for_task_folder(str(store))
    history = get_artifact_store().history(workspace, "note.final", "note")

    assert [item.version for item in history] == [1, 2]
    assert note_store.read_snapshot("owner", "task-1", history[-1].id).content == "# v3"
    assert len(get_artifact_store().list_workspace_checkpoints(workspace)) == 2
    assert note_store.list_snapshots("owner", "task-1")[0].source == "import"

    _save("# v4", source="edit", now=NOW + timedelta(seconds=20 + 300))
    history = get_artifact_store().history(workspace, "note.final", "note")
    assert [item.version for item in history] == [1, 2, 3]
    assert note_store.read_snapshot("owner", "task-1", history[-1].id).content == "# v4"


def test_system_sources_are_recorded_on_their_versions(store):
    _save("# v1", source="import", now=NOW)
    _save("# v2", source="enrichment", now=NOW + timedelta(seconds=1))
    _save("# v3", source="replace", now=NOW + timedelta(seconds=2))
    _save("# v4", source="restore", now=NOW + timedelta(seconds=3))

    versions = note_store.list_snapshots("owner", "task-1")

    assert [v.source for v in versions] == ["replace", "enrichment", "import"]
    assert len(versions) == 3
    assert _contents(store) == ["# v3", "# v2", "# v1"]


def test_same_content_saves_both_record_versions(store):
    _save("# base", source="import", now=NOW)
    _save("# base", source="edit", now=NOW + timedelta(seconds=1))

    versions = note_store.list_snapshots("owner", "task-1")
    history = get_artifact_store().history(workspace_for_task_folder(str(store)), "note.final", "note")

    assert [version.source for version in versions] == ["import"]
    assert note_store.read_snapshot("owner", "task-1", versions[0].id).content == "# base"
    assert [item.version for item in history] == [1, 2]


def test_generated_image_sidecar_is_not_the_previous_note(store):
    _save("# original lecture", source="import", now=NOW, file_name="Lecture.md")
    sidecar = store / "note_with_images.md"
    sidecar.write_text("# generated replacement", encoding="utf-8")
    future = (NOW + timedelta(seconds=100)).timestamp()
    os.utime(sidecar, (future, future))

    _save(
        "# generated replacement",
        source="generate",
        now=NOW + timedelta(seconds=101),
        file_name="note.md",
    )

    versions = note_store.list_snapshots("owner", "task-1")
    assert len(versions) == 1
    assert versions[0].source == "import"
    assert note_store.read_snapshot("owner", "task-1", versions[0].id).content == "# original lecture"


def test_first_generation_ignores_the_image_sidecar_when_choosing_previous_content(store):
    sidecar = store / "note_with_images.md"
    sidecar.write_text("# generated replacement", encoding="utf-8")

    _save("# generated replacement", source="generate", now=NOW)

    assert note_store.list_snapshots("owner", "task-1") == []


def test_saves_keep_version_history_for_kernel_retention(store):
    _save("# v0", source="import", now=NOW)
    for index in range(1, 6):
        _save(f"# v{index}", source="enrichment", now=NOW + timedelta(seconds=index))

    versions = note_store.list_snapshots("owner", "task-1")

    assert len(versions) == 5
    assert _contents(store) == ["# v4", "# v3", "# v2", "# v1", "# v0"]
    assert [v.created_at for v in versions] == sorted([v.created_at for v in versions], reverse=True)


def test_concurrent_saves_with_same_expected_version_leave_one_winner(store):
    _save("# base", source="import", now=NOW)

    def writer(content: str):
        try:
            return _save(content, source="edit", now=NOW + timedelta(seconds=1), expected_version=1)
        except Exception as exc:
            return exc

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(writer, ["# first", "# second"]))

    winners = [result for result in results if not isinstance(result, Exception)]
    errors = [result for result in results if isinstance(result, Exception)]
    assert len(winners) == 1
    assert len(errors) == 1 and isinstance(errors[0], NoteVersionConflict)
    assert errors[0].server_version == 2
    assert note_store.read_snapshot(
        "owner", "task-1", note_store.list_snapshots("owner", "task-1")[0].id
    ).content == "# base"
    assert note_helpers._get_note_version("owner", "task-1") == 2


def _digest(content: str) -> str:
    return hashlib.sha256(content.encode("utf-8")).hexdigest()


def test_in_flight_save_written_first_accepts_the_close_request(store):
    _save("# base", source="import", now=NOW)
    _save("# stale", source="edit", now=NOW + timedelta(seconds=1), expected_version=1)

    saved = _save(
        "# latest",
        source="edit",
        now=NOW + timedelta(seconds=2),
        expected_version=1,
        in_flight_sha256=_digest("# stale"),
    )

    assert saved.version == 3
    assert note_helpers._read_file_content("owner", "task-1", "note.md") == "# latest"


def test_close_request_written_first_rejects_the_older_save(store):
    _save("# base", source="import", now=NOW)
    _save("# latest", source="edit", now=NOW + timedelta(seconds=1), expected_version=1)

    with pytest.raises(NoteVersionConflict) as error:
        _save("# stale", source="edit", now=NOW + timedelta(seconds=2), expected_version=1)

    assert error.value.server_version == 2
    assert note_helpers._read_file_content("owner", "task-1", "note.md") == "# latest"


def test_in_flight_digest_must_match_the_server_body(store):
    _save("# base", source="import", now=NOW)
    _save("# other writer", source="edit", now=NOW + timedelta(seconds=1), expected_version=1)

    with pytest.raises(NoteVersionConflict) as error:
        _save(
            "# latest",
            source="edit",
            now=NOW + timedelta(seconds=2),
            expected_version=1,
            in_flight_sha256=_digest("# stale"),
        )

    assert error.value.server_version == 2
    assert note_helpers._read_file_content("owner", "task-1", "note.md") == "# other writer"


def test_in_flight_digest_is_rejected_more_than_one_version_ahead(store):
    _save("# base", source="import", now=NOW)
    _save("# first", source="edit", now=NOW + timedelta(seconds=1), expected_version=1)
    _save("# second", source="edit", now=NOW + timedelta(seconds=2), expected_version=2)

    with pytest.raises(NoteVersionConflict) as error:
        _save(
            "# latest",
            source="edit",
            now=NOW + timedelta(seconds=3),
            expected_version=1,
            in_flight_sha256=_digest("# second"),
        )

    assert error.value.server_version == 3
    assert note_helpers._read_file_content("owner", "task-1", "note.md") == "# second"


def test_in_flight_digest_matches_utf8_and_crlf_content(store):
    _save("# base", source="import", now=NOW)
    in_flight = "# 旧标题\r\n\r\n中文与 emoji 😀\r\n"
    _save(in_flight, source="edit", now=NOW + timedelta(seconds=1), expected_version=1)
    latest = "# 新标题\r\n\r\n最新 🎉\r\n"

    saved = _save(
        latest,
        source="edit",
        now=NOW + timedelta(seconds=2),
        expected_version=1,
        in_flight_sha256=_digest(in_flight),
    )

    assert saved.version == 3
    assert note_helpers._read_file_content("owner", "task-1", "note.md") == latest


def test_restore_records_current_content_and_returns_restored_version(store):
    _save("# v1", source="import", now=NOW)
    _save("# v2", source="enrichment", now=NOW + timedelta(seconds=1))
    _save("# v3", source="replace", now=NOW + timedelta(seconds=2))
    old = next(
        v
        for v in note_store.list_snapshots("owner", "task-1")
        if note_store.read_snapshot("owner", "task-1", v.id).content == "# v1"
    )

    restored = note_store.restore_snapshot("owner", "task-1", old.id, expected_version=3)

    assert restored.version == 4
    assert restored.content == "# v1"
    assert note_helpers._read_file_content("owner", "task-1", "note.md") == "# v1"
    versions = note_store.list_snapshots("owner", "task-1")
    assert versions[0].source == "replace"
    assert note_store.read_snapshot("owner", "task-1", versions[0].id).content == "# v3"


def test_list_snapshots_returns_only_versions_for_the_current_note_format(store):
    _save("# current markdown", source="import", now=NOW)
    workspace = workspace_for_task_folder(str(store))
    artifacts = get_artifact_store()
    artifacts.put_text(
        workspace,
        "note.final",
        "note",
        "<h1>old html</h1>",
        status="superseded",
        producer="user:import",
        validation_report={"file_name": "note.html"},
        created_at=NOW,
    )
    artifacts.put_text(
        workspace,
        "note.final",
        "note",
        "# old markdown",
        status="superseded",
        producer="user:edit",
        validation_report={"file_name": "note.md"},
        created_at=NOW,
    )

    versions = note_store.list_snapshots("owner", "task-1")

    assert [version.note_file for version in versions] == ["note.md"]
    assert note_store.read_snapshot("owner", "task-1", versions[0].id).content == "# old markdown"


def test_legacy_snapshot_files_migrate_once_and_are_removed(store):
    workspace = workspace_for_task_folder(str(store))
    (store / "note_history").mkdir()
    (store / "note_history" / "20261101T083000Z-Lecture.md").write_text("# old backup", encoding="utf-8")
    (store / "note_history" / "20261101T090000.000000Z~edit~note.md").write_text("# edit", encoding="utf-8")

    versions = note_store.list_snapshots("owner", "task-1")

    assert [v.source for v in versions] == ["edit", "enrichment"]
    assert _contents(store) == ["# edit", "# old backup"]
    assert not (store / "note_history").exists()
    assert get_artifact_store().is_workspace_migrated(workspace, MIGRATION_NAME)
    assert migrate_legacy_note_history(str(store)) == 0
    history = get_artifact_store().history(workspace, "note.final", "note")
    assert [item.producer for item in history] == ["user:enrichment", "user:edit"]
    assert [item.status for item in history] == ["superseded", "superseded"]
    assert len(get_artifact_store().list_workspace_checkpoints(workspace)) == 2

    (store / "note_history").mkdir()
    (store / "note_history" / "20261102T000000Z-new.md").write_text("# marker blocks rerun", encoding="utf-8")
    assert len(note_store.list_snapshots("owner", "task-1")) == 2
    assert (store / "note_history" / "20261102T000000Z-new.md").exists()


def test_legacy_migration_skips_snapshot_content_already_recorded(store, monkeypatch):
    _save("# current", source="import", now=NOW)
    history_dir = store / "note_history"
    history_dir.mkdir()
    (history_dir / "20261101T083000Z-note.md").write_text("# current", encoding="utf-8")
    workspace = workspace_for_task_folder(str(store))
    before = len(get_artifact_store().history(workspace, "note.final", "note"))

    assert migrate_legacy_note_history(str(store)) == 0
    assert len(get_artifact_store().history(workspace, "note.final", "note")) == before
    assert not history_dir.exists()


@pytest.mark.parametrize(
    ("file_name", "content", "expected_content_type"),
    [
        ("note.md", "# note", "text/markdown; charset=utf-8"),
        ("note.html", "<h1>note</h1>", "text/html; charset=utf-8"),
    ],
)
def test_save_sets_the_note_content_type(store, monkeypatch, file_name, content, expected_content_type):
    calls: list[tuple[str, str | None]] = []
    real_write = note_store.UniversalFileHandler.write_file

    def capture(path, body, *args, **kwargs):
        calls.append((path, kwargs.get("content_type")))
        return real_write(path, body, *args, **kwargs)

    monkeypatch.setattr(note_store.UniversalFileHandler, "write_file", staticmethod(capture))

    _save(content, source="import", file_name=file_name, now=NOW)

    assert [call for call in calls if call[0] == str(store / file_name)] == [
        (str(store / file_name), expected_content_type)
    ]


def test_save_fails_and_keeps_content_when_artifact_write_fails(store, monkeypatch):
    _save("# v1", source="import", now=NOW)

    def fail(*args, **kwargs):
        raise RuntimeError("artifact store unavailable")

    monkeypatch.setattr(note_store, "record_note_final", fail)
    with pytest.raises(note_store.NoteWriteError):
        _save("# v2", source="enrichment", now=NOW + timedelta(seconds=1))

    assert note_helpers._read_file_content("owner", "task-1", "note.md") == "# v1"
    assert note_helpers._get_note_version("owner", "task-1") == 1


def test_version_id_validation_rejects_path_traversal(store):
    assert note_store.read_snapshot("owner", "task-1", "../note.md") is None
    assert note_store.read_snapshot("owner", "task-1", "not-a-version.md") is None


def test_long_note_file_name_is_kept_in_artifact_metadata(store):
    long_name = "n" * 220 + ".md"
    _save("# old long note", source="import", now=NOW, file_name=long_name)
    _save("# new long note", source="enrichment", now=NOW + timedelta(seconds=1), file_name=long_name)

    latest = note_store.list_snapshots("owner", "task-1")[0]
    assert latest.note_file == long_name
    assert note_store.read_snapshot("owner", "task-1", latest.id).content == "# old long note"
    assert note_helpers._read_file_content("owner", "task-1", long_name) == "# new long note"


def test_rename_records_the_overwritten_target_as_a_checkpoint(store):
    _save("# current old file", source="import", now=NOW, file_name="old.md")
    target = store / "target.md"
    target.write_text("# existing target", encoding="utf-8")
    old_mtime = (store / "old.md").stat().st_mtime
    os.utime(target, (old_mtime - 10, old_mtime - 10))

    saved = _save(
        "# renamed body",
        source="rename",
        now=NOW + timedelta(seconds=1),
        file_name="target.md",
        expected_file_name="old.md",
        remove_file_names=("old.md",),
    )

    assert saved.version == 2
    versions = note_store.list_snapshots("owner", "task-1")
    assert {note_store.read_snapshot("owner", "task-1", version.id).content for version in versions} == {
        "# current old file",
        "# existing target",
    }
    assert not (store / "old.md").exists()
    assert (store / "target.md").read_text(encoding="utf-8") == "# renamed body"


def test_standalone_folder_save_records_previous_and_current_versions(tmp_path, monkeypatch):
    monkeypatch.setattr(note_helpers, "_use_object_storage", lambda: False)
    monkeypatch.setattr(note_helpers, "_get_task_lock", lambda *_args: nullcontext())
    folder = tmp_path / "standalone"
    folder.mkdir()
    note_path = folder / "note.md"
    note_path.write_text("# previous", encoding="utf-8")

    note_store.save_note_in_folder(str(folder), "# next", source="generate", file_name="note.md", now=NOW)

    assert note_path.read_text(encoding="utf-8") == "# next"
    assert not (folder / "note_history").exists()
    history = get_artifact_store().history(
        workspace_for_task_folder(str(folder)), "note.final", "note"
    )
    assert [get_artifact_store().read_text(item) for item in history] == ["# previous", "# next"]


@pytest.mark.parametrize("stage", ["version", "list", "content"])
def test_object_storage_failures_abort_save_without_writing(monkeypatch, stage):
    monkeypatch.setattr(note_helpers, "_use_object_storage", lambda: True)
    monkeypatch.setattr(note_helpers, "resolve_user_task_folder", lambda *args: "/tmp/unused-task-folder")
    s3 = MagicMock()
    s3.bucket_name = "notes"
    s3.list_files_strict.return_value = [
        {"name": "users/owner/tasks/task-1/note.md", "size": 7, "last_modified": NOW},
    ]

    def get_object(**kwargs):
        key = kwargs["Key"]
        if stage == "version" or (stage == "content" and key.endswith("/note.md")):
            raise ClientError({"Error": {"Code": "AccessDenied"}}, "GetObject")
        if key.endswith("/.note_version"):
            return {"Body": BytesIO(b"1")}
        return {"Body": BytesIO(b"# old")}

    s3.s3_client.get_object.side_effect = get_object
    if stage == "list":
        s3.list_files_strict.side_effect = ClientError({"Error": {"Code": "AccessDenied"}}, "ListObjectsV2")
    monkeypatch.setattr(note_helpers, "S3Service", lambda: s3)

    with pytest.raises(ClientError):
        note_store.save_note("owner", "task-1", "# new", source="edit")

    s3.s3_client.put_object.assert_not_called()


def test_s3_task_exists_uses_listed_note_metadata_without_reading_the_body(monkeypatch):
    monkeypatch.setattr(note_helpers, "_use_object_storage", lambda: True)
    monkeypatch.setattr(note_helpers, "resolve_user_task_folder", lambda *args: "/tmp/unused-task-folder")
    s3 = MagicMock()
    s3.bucket_name = "notes"
    s3.list_files_strict.return_value = [
        {"name": "users/owner/tasks/task-1/note.md", "size": 7, "last_modified": NOW},
        {"name": "users/owner/tasks/task-1/note_highlights.json", "size": 20, "last_modified": NOW},
    ]
    s3.s3_client.get_object.side_effect = AssertionError("task_exists must not read the note body")
    s3.s3_client.head_object.side_effect = AssertionError("listing already proves existence")
    monkeypatch.setattr(note_helpers, "S3Service", lambda: s3)

    assert note_store.task_exists("owner", "task-1") is True
    s3.list_files_strict.assert_called_once_with(prefix="users/owner/tasks/task-1/")

    s3.list_files_strict.return_value = []
    assert note_store.task_exists("owner", "task-2") is False


def test_note_save_and_restore_use_the_bounded_note_lock(tmp_path, monkeypatch):
    monkeypatch.setattr(note_helpers, "_use_object_storage", lambda: False)
    monkeypatch.setattr(note_helpers, "resolve_user_task_folder", lambda *args: str(tmp_path))
    monkeypatch.setattr(note_helpers, "_get_task_lock", lambda *_args: nullcontext())
    calls: list[tuple[str, int | None]] = []

    @contextmanager
    def record_lock(name: str, timeout: int | None = None):
        calls.append((name, timeout))
        yield

    monkeypatch.setattr(note_store, "named_lock", record_lock)

    note_store.save_note("owner", "task-1", "# v1", source="import", now=NOW)
    note_store.save_note("owner", "task-1", "# v2", source="edit", now=NOW + timedelta(seconds=1))
    snapshot_id = note_store.list_snapshots("owner", "task-1")[0].id
    note_store.restore_snapshot("owner", "task-1", snapshot_id, now=NOW + timedelta(seconds=2))

    assert calls == [
        ("note:owner:task-1", 10),
        ("note:owner:task-1", 10),
        ("note:owner:task-1", 10),
    ]


def test_reading_a_legacy_note_registers_note_final_once(store, monkeypatch):
    artifact_store = get_artifact_store()
    (store / "note.md").write_text("# legacy", encoding="utf-8")

    assert note_store._read_note_content("owner", "task-1", "note.md") == "# legacy"

    def unexpected_store():
        raise AssertionError("repeated note read must not query the artifact head")

    monkeypatch.setattr(note_store, "get_artifact_store", unexpected_store)
    assert note_store._read_note_content("owner", "task-1", "note.md") == "# legacy"

    history = artifact_store.history(workspace_for_task_folder(str(store)), "note.final", "note")
    assert len(history) == 1
    assert history[0].producer == "legacy"
    assert artifact_store.read_text(history[0]) == "# legacy"
    assert history[0].validation_report == {"file_name": "note.md"}


def test_note_save_fails_and_leaves_no_files_when_artifact_registration_fails(store, monkeypatch):
    def fail(*args, **kwargs):
        raise RuntimeError("artifact store down")

    monkeypatch.setattr(note_store, "record_note_final", fail)

    with pytest.raises(note_store.NoteWriteError):
        _save("# v1", source="import", now=NOW)

    assert not (store / "note.md").exists()
    assert note_helpers._get_note_version("owner", "task-1") == 0

    folder = store / "standalone"
    folder.mkdir()
    with pytest.raises(note_store.NoteWriteError):
        note_store.save_note_in_folder(str(folder), "# standalone", source="generate", file_name="note.md", now=NOW)
    assert not (folder / "note.md").exists()


def test_legacy_note_check_cache_is_bounded(monkeypatch):
    from app.notes import note_store as store_module

    monkeypatch.setattr(store_module, "_LEGACY_NOTE_CHECKED_LIMIT", 2)
    with store_module._LEGACY_NOTE_CHECKED_LOCK:
        store_module._LEGACY_NOTE_CHECKED.clear()
    try:
        store_module._mark_note_artifact_checked("one")
        store_module._mark_note_artifact_checked("two")
        store_module._mark_note_artifact_checked("three")
        assert store_module._note_artifact_checked("three")
        assert not store_module._note_artifact_checked("one")
        assert list(store_module._LEGACY_NOTE_CHECKED) == ["two", "three"]
    finally:
        with store_module._LEGACY_NOTE_CHECKED_LOCK:
            store_module._LEGACY_NOTE_CHECKED.clear()


def test_ensure_note_checkpoint_records_current_note(store, monkeypatch):
    monkeypatch.setattr(note_helpers, "_get_task_lock", lambda *_args: nullcontext())
    (store / "note.md").write_text("# current", encoding="utf-8")

    artifact_id = note_store.ensure_note_checkpoint_in_folder(
        str(store), "note.md", "# current", source="enrichment", now=NOW
    )

    assert artifact_id is not None
    head = get_artifact_store().head(workspace_for_task_folder(str(store)), "note.final", "note")
    assert head is not None and head.id == artifact_id
    assert head.producer == "user:enrichment"


def test_rename_save_failure_keeps_old_file_and_content(store, monkeypatch):
    _save("# old file", source="import", now=NOW, file_name="old.md")

    def fail(*args, **kwargs):
        raise RuntimeError("artifact store unavailable")

    monkeypatch.setattr(note_store, "record_note_final", fail)
    with pytest.raises(note_store.NoteWriteError):
        _save(
            "# renamed content",
            source="rename",
            now=NOW + timedelta(seconds=1),
            file_name="new.md",
            expected_file_name="old.md",
            remove_file_names=("old.md",),
        )

    assert (store / "old.md").read_text(encoding="utf-8") == "# old file"
    assert not (store / "new.md").exists()
    assert note_helpers._get_note_version("owner", "task-1") == 1


def test_edit_coalesce_window_can_be_shortened_by_config(store, monkeypatch):
    monkeypatch.setattr(settings, "NOTE_EDIT_COALESCE_SECONDS", 1)
    _save("# v1", source="import", now=NOW)
    _save("# v2", source="edit", now=NOW + timedelta(seconds=1))
    _save("# v3", source="edit", now=NOW + timedelta(seconds=3))

    history = get_artifact_store().history(
        workspace_for_task_folder(str(store)), "note.final", "note"
    )
    assert [item.version for item in history] == [1, 2, 3]
    assert [item.source for item in note_store.list_snapshots("owner", "task-1")] == ["edit", "import"]


def test_amend_failure_falls_back_to_a_new_version_with_user_text_in_head(store, monkeypatch):
    from app.kernel.artifacts import ArtifactStoreError

    _save("# v1", source="import", now=NOW)
    _save("# first edit", source="edit", now=NOW + timedelta(seconds=1))
    artifact_store = get_artifact_store()

    def fail_amend(*args, **kwargs):
        raise ArtifactStoreError("head changed")

    monkeypatch.setattr(artifact_store, "amend_text", fail_amend)
    saved = _save("# second edit", source="edit", now=NOW + timedelta(seconds=2))

    assert saved.version == 3
    workspace = workspace_for_task_folder(str(store))
    history = artifact_store.history(workspace, "note.final", "note")
    assert [item.version for item in history] == [1, 2, 3]
    head = artifact_store.head(workspace, "note.final", "note")
    assert head is not None and artifact_store.read_text(head) == "# second edit"
    assert note_helpers._read_file_content("owner", "task-1", "note.md") == "# second edit"


def test_generated_note_records_acceptance_and_user_edit_clears_it(store, monkeypatch):
    calls = []

    def fake(task_folder, content, *, language):
        calls.append(language)
        return {
            "passed": False,
            "issues": [
                {
                    "code": "empty_section",
                    "severity": "error",
                    "message": "This section needs content.",
                    "location": "line 3",
                }
            ],
            "issue_count": 1,
            "metrics": {},
        }

    monkeypatch.setattr(note_store, "_acceptance_for_generated_note", fake)
    saved = _save("# Topic\n\n## Empty\n", source="generate", file_name="note.md", language="中文")
    workspace = workspace_for_task_folder(str(store))
    head = get_artifact_store().head(workspace, "note.final", "note")
    assert calls == ["中文"]
    assert head.validation_report["file_name"] == "note.md"
    assert head.validation_report["acceptance"]["passed"] is False

    _save(
        "# Topic\n\n## Empty\n\nFilled.\n",
        source="edit",
        file_name="note.md",
        now=NOW + timedelta(seconds=301),
    )
    head = get_artifact_store().head(workspace, "note.final", "note")
    assert head.version == saved.version + 1
    assert head.validation_report == {"file_name": "note.md"}
    assert calls == ["中文"]


def test_generated_enrichment_records_acceptance_and_coalesced_edit_clears_it(store, monkeypatch):
    monkeypatch.setattr(
        note_store,
        "_acceptance_for_generated_note",
        lambda *_args, **_kwargs: {"passed": True, "issues": [], "issue_count": 0, "metrics": {}},
    )
    _save("# Lecture\n\nBody\n", source="enrichment", file_name="note.md", language="English")
    workspace = workspace_for_task_folder(str(store))
    head = get_artifact_store().head(workspace, "note.final", "note")
    assert head.validation_report["acceptance"]["passed"] is True

    first = _save("# Lecture\n\nBody one\n", source="edit", now=NOW + timedelta(seconds=1))
    _save("# Lecture\n\nChanged\n", source="edit", now=NOW + timedelta(seconds=3))
    head = get_artifact_store().head(workspace, "note.final", "note")
    assert head.version == first.version
    assert len(get_artifact_store().history(workspace, "note.final", "note")) == first.version
    assert head.validation_report == {"file_name": "note.md"}


def test_manual_save_with_bad_reference_succeeds_without_acceptance(store, monkeypatch):
    def unexpected(*_args, **_kwargs):
        raise AssertionError("manual saves must not run acceptance")

    monkeypatch.setattr(note_store, "_acceptance_for_generated_note", unexpected)
    saved = _save(
        "# Topic\n\n*slides-[deadbeef_999]\n",
        source="edit",
        file_name="note.md",
    )
    workspace = workspace_for_task_folder(str(store))
    head = get_artifact_store().head(workspace, "note.final", "note")
    assert saved.version == 1
    assert head.validation_report == {"file_name": "note.md"}


def test_generated_note_saves_when_node_render_check_is_unavailable(store, monkeypatch):
    from app.note_generation import note_validator
    from app.shared.agents_bridge import AgentBridgeError

    def unavailable(*_args, **_kwargs):
        raise AgentBridgeError("unavailable")

    monkeypatch.setattr(note_validator, "check_markdown", unavailable)
    saved = _save("# Topic\n\nBody\n", source="generate", file_name="note.md", language="中文")
    workspace = workspace_for_task_folder(str(store))
    head = get_artifact_store().head(workspace, "note.final", "note")
    assert saved.version == 1
    report = head.validation_report["acceptance"]
    assert report["passed"] is None
    assert report["error"] == "ValidationUnavailable"
    assert note_store.read_snapshot("owner", "task-1", head.id).content == "# Topic\n\nBody\n"


def test_generated_note_with_empty_section_still_saves_with_report(store):
    import shutil

    from app.shared.agents_bridge import AGENTS_CLI_PATH

    if shutil.which("node") is None or not AGENTS_CLI_PATH.exists():
        pytest.skip("Node render check CLI is not available in this runtime")
    note_store.save_note(
        "owner",
        "task-1",
        "# Topic\n\n## Empty\n",
        source="generate",
        file_name="note.md",
        language="中文",
    )
    workspace = workspace_for_task_folder(str(store))
    head = get_artifact_store().head(workspace, "note.final", "note")
    report = head.validation_report["acceptance"]
    assert report["passed"] is False
    assert "empty_section" in {issue["code"] for issue in report["issues"] if issue["severity"] == "error"}


def test_resumed_generated_save_reuses_the_existing_head_report(store, monkeypatch):
    calls = []

    def fake(task_folder, content, *, language):
        calls.append(language)
        return {"passed": True, "issues": [], "issue_count": 0, "metrics": {"call": len(calls)}}

    monkeypatch.setattr(note_store, "_acceptance_for_generated_note", fake)
    note_store.save_note(
        "owner",
        "task-1",
        "# Topic\n\nBody\n",
        source="generate",
        file_name="note.md",
        language="中文",
    )
    workspace = workspace_for_task_folder(str(store))
    head = get_artifact_store().head(workspace, "note.final", "note")
    assert calls == ["中文"] and head.validation_report["acceptance"]["metrics"] == {"call": 1}

    note_helpers._set_note_version("owner", "task-1", 2)
    note_store.finish_note_save(
        "owner",
        "task-1",
        "# Topic\n\nBody\n",
        source="generate",
        file_name="note.md",
        resume_from_version=1,
        language="中文",
    )
    head = get_artifact_store().head(workspace, "note.final", "note")
    assert calls == ["中文"]
    assert head.validation_report["acceptance"]["metrics"] == {"call": 1}


def test_load_acceptance_reads_error_issues_from_relevant_heads(store, monkeypatch):
    def fake(task_folder, content, *, language):
        return {
            "passed": False,
            "issues": [
                {"code": "empty_section", "severity": "error", "message": "Fill it.", "location": "line 3"},
                {"code": "no_headings", "severity": "warning", "message": "Add headings."},
            ],
            "issue_count": 2,
            "metrics": {},
        }

    monkeypatch.setattr(note_store, "_acceptance_for_generated_note", fake)
    _save("# Topic\n\n## Empty\n", source="generate", file_name="note.md", language="中文")
    acceptance = note_helpers.load_acceptance(str(store))
    assert acceptance is not None
    assert acceptance["issues"] == [
        {
            "kind": "note.final",
            "code": "empty_section",
            "severity": "error",
            "message": "Fill it.",
            "location": "line 3",
        }
    ]
    assert isinstance(acceptance["report_id"], str) and acceptance["report_id"]
    assert acceptance["previous_version_id"] is None

    with monkeypatch.context() as patch:
        patch.setattr(get_artifact_store(), "history", MagicMock(side_effect=RuntimeError("history unavailable")))
        assert note_helpers.load_acceptance(str(store)) == acceptance

    _save("# Topic\n\nBody\n", source="edit", file_name="note.md", now=NOW + timedelta(seconds=301))
    assert note_helpers.load_acceptance(str(store)) is None


@pytest.fixture
def retention_store(request, monkeypatch):
    from app.notes import search_index
    from app.persistence import artifacts as data_api_artifacts
    from tests.notes.data_api_scratch import scratch_database

    backend = getattr(request, "param", "sqlalchemy")
    monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", backend)
    monkeypatch.setattr(note_store, "named_lock", lambda _name, timeout=None: nullcontext())
    if backend == "sqlalchemy":
        yield get_artifact_store()
        return
    with scratch_database("test_note_retention", "artifacts, artifact_heads, op_records") as database:
        monkeypatch.setattr(data_api_artifacts, "_database", lambda: database)
        monkeypatch.setattr(search_index, "_database", lambda: database)
        yield get_artifact_store()


def _eight_days_later() -> datetime:
    """Versions age from the database time of their replacement."""
    return datetime.now(UTC) + timedelta(days=8)


@pytest.mark.parametrize("retention_store", ["sqlalchemy", "data_api"], indirect=True)
def test_retention_preserves_the_edited_note_after_two_failed_generations(retention_store, data_tmp_path):
    username = data_tmp_path.parent.name
    folder = str(data_tmp_path / "task-1")
    workspace = workspace_for_task_folder(folder)
    note = (workspace, "note.final", "note")
    note_store.save_note(
        username, "task-1", "# Topic\n\nFirst lecture.\n", source="generate", now=NOW - timedelta(days=10)
    )
    original = "# Topic\n\nMy own words.\n"
    note_store.save_note(username, "task-1", original, source="edit", now=NOW - timedelta(days=9))
    good = retention_store.head(*note)
    note_store.save_note(
        username, "task-1", "# Topic\n\nFirst retry.\n\n## Empty section\n",
        source="generate", now=NOW - timedelta(days=8),
    )
    saved = note_store.save_note(
        username, "task-1", "# Topic\n\nDiscussion.\n\n## Empty section\n", source="generate", now=NOW
    )

    run_retention(username=username, workspace=workspace, now=_eight_days_later())

    assert [row.version for row in retention_store.history(*note)] == [good.version, saved.version]
    acceptance = note_helpers.load_acceptance(folder)
    assert "empty_section" in {issue["code"] for issue in acceptance["issues"]}
    assert acceptance["previous_version_id"] == good.id
    restored = note_store.restore_snapshot(
        username, "task-1", acceptance["previous_version_id"], expected_version=saved.version, now=NOW
    )
    assert restored.content == original
    assert note_helpers._read_file_content(username, "task-1", "note.md") == original
    assert note_helpers.load_acceptance(folder) is None

    run_retention(username=username, workspace=workspace, now=_eight_days_later())
    assert [row.version for row in retention_store.history(*note)] == [restored.version]


@pytest.mark.parametrize("source", ["edit", "generate"])
def test_load_acceptance_offers_latest_restorable_note_before_failed_attempts(store, monkeypatch, source):
    def validate(_folder, content, *, language):
        passed = content == "# Good"
        issues = [] if passed else [{"code": "empty_section", "severity": "error", "message": "Fill it."}]
        return {"passed": passed, "issues": issues}

    monkeypatch.setattr(note_store, "_acceptance_for_generated_note", validate)
    workspace = workspace_for_task_folder(str(store))
    artifacts = get_artifact_store()
    _save("# Original", source="import")
    _save("# Good", source=source, now=NOW + timedelta(seconds=301))
    good = artifacts.head(workspace, "note.final", "note")
    _save("# Failed", source="generate", now=NOW + timedelta(seconds=302))
    artifacts.put_text(workspace, "note.final", "note", "# Pending", status="staged")
    saved = _save("# Retry", source="generate", now=NOW + timedelta(seconds=303))

    acceptance = note_helpers.load_acceptance(str(store))
    assert acceptance["previous_version_id"] == good.id
    restored = note_store.restore_snapshot(
        "owner", "task-1", acceptance["previous_version_id"], expected_version=saved.version
    )
    assert restored.content == "# Good"
    assert note_helpers.load_acceptance(str(store)) is None


def test_undoing_a_restore_brings_back_the_failed_draft_and_its_reasons(retention_store, data_tmp_path):
    username = data_tmp_path.parent.name
    folder = str(data_tmp_path / "task-1")
    note = (workspace_for_task_folder(folder), "note.final", "note")
    draft = "# Topic\n\nDiscussion.\n\n## Empty section\n"
    note_store.save_note(username, "task-1", draft, source="generate", now=NOW - timedelta(days=9))
    first = note_helpers.load_acceptance(folder)
    assert note_helpers._read_file_content(username, "task-1", "note.md") == draft
    assert first["issues"] and first["previous_version_id"] is None

    edited = "# Topic\n\nMy own words.\n"
    note_store.save_note(username, "task-1", edited, source="edit", now=NOW - timedelta(days=8))
    good = retention_store.head(*note)
    note_store.save_note(username, "task-1", draft, source="generate", now=NOW)
    failed = retention_store.head(*note)
    note_store.restore_snapshot(username, "task-1", good.id, now=NOW)
    assert note_helpers.load_acceptance(folder) is None

    note_store.restore_snapshot(username, "task-1", failed.id, now=NOW)
    run_retention(username=username, workspace=note[0], now=_eight_days_later())

    assert len(retention_store.history(*note)) == 2
    acceptance = note_helpers.load_acceptance(folder)
    assert note_helpers._read_file_content(username, "task-1", "note.md") == draft
    assert acceptance["issues"] == first["issues"]
    restored = note_store.restore_snapshot(username, "task-1", acceptance["previous_version_id"])
    assert restored.content == edited


def test_renaming_a_failed_draft_keeps_its_reasons_and_the_previous_version(retention_store, data_tmp_path):
    username = data_tmp_path.parent.name
    folder = str(data_tmp_path / "task-1")
    workspace = workspace_for_task_folder(folder)
    note_store.save_note(
        username, "task-1", "# Topic\n\nFirst lecture.\n", source="generate", now=NOW - timedelta(days=9)
    )
    good = retention_store.head(workspace, "note.final", "note")
    body = "Discussion.\n\n## Empty section\n"
    saved = note_store.save_note(username, "task-1", f"# Topic\n\n{body}", source="generate", now=NOW)
    issues = note_helpers.load_acceptance(folder)["issues"]

    note_store.save_note(
        username,
        "task-1",
        f"# Renamed\n\n{body}",
        source="rename",
        expected_version=saved.version,
        file_name="Renamed.md",
        expected_file_name="note.md",
        remove_file_names=("note.md",),
        now=NOW,
    )
    run_retention(username=username, workspace=workspace, now=_eight_days_later())

    acceptance = note_helpers.load_acceptance(folder)
    assert acceptance is not None
    assert acceptance["issues"] == issues
    assert acceptance["previous_version_id"] == good.id


def test_load_acceptance_includes_recording_and_slide_artifacts(store, monkeypatch):
    workspace = workspace_for_task_folder(str(store))
    _save("# Original", source="import")
    _save("# Current", source="edit")
    artifacts = get_artifact_store()
    history = MagicMock(wraps=artifacts.history)
    monkeypatch.setattr(artifacts, "history", history)
    assert note_helpers.load_acceptance(str(store)) is None
    history.assert_not_called()
    artifacts.put_json(
        workspace, "recording.transcript", "transcript", {"format": "txt", "content": "   "}
    )
    acceptance = note_helpers.load_acceptance(str(store))
    assert acceptance is not None
    assert [(issue["kind"], issue["code"]) for issue in acceptance["issues"]] == [
        ("recording.transcript", "empty_artifact")
    ]
    assert acceptance["report_id"]
    assert acceptance["previous_version_id"] is None
    history.assert_not_called()


def test_load_acceptance_returns_none_when_the_store_fails(store, monkeypatch):
    def broken():
        raise RuntimeError("store unavailable")

    monkeypatch.setattr("app.kernel.artifacts.get_artifact_store", broken)
    assert note_helpers.load_acceptance(str(store)) is None
