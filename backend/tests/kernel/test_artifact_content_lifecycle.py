"""Artifact content survives ambiguous commits and concurrent retention."""

from __future__ import annotations

import shutil
from collections.abc import Iterator
from contextlib import contextmanager, nullcontext
from dataclasses import replace
from datetime import timedelta
from pathlib import Path
from typing import Any
from uuid import uuid4

import pytest
from sqlmodel import Session

from app.core.config import settings
from app.core.db import engine
from app.kernel.artifacts import (
    Artifact,
    ArtifactContentGone,
    ArtifactStoreError,
    BaseArtifactStore,
    OpContext,
    PreparedArtifact,
    ReferenceArtifact,
    get_artifact_store,
    workspace_for_task_folder,
    write_context,
)
from app.kernel.checkpoints import CheckpointUnavailable, rewind_checkpoint, undo_group
from app.notes import note_helpers, note_store
from app.persistence import artifacts as data_api_artifacts
from app.persistence import task_jobs as data_api_tasks
from app.shared.path_helper import UniversalFileHandler, get_app_dir
from tests.notes.data_api_scratch import PgDatabase, PgTransaction, scratch_database

pytestmark = pytest.mark.skipif(engine.dialect.name != "postgresql", reason="kernel tests run on PostgreSQL")


@pytest.fixture(scope="module")
def data_api_database():
    with scratch_database("test_artifact_lifecycle", "artifacts, artifact_heads, op_records") as database:
        yield database


@pytest.fixture(params=["sqlalchemy", "data_api"])
def store(request: pytest.FixtureRequest, monkeypatch: pytest.MonkeyPatch) -> Iterator[BaseArtifactStore]:
    monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", request.param)
    if request.param == "sqlalchemy":
        yield get_artifact_store()
        return
    database = request.getfixturevalue("data_api_database")
    database.reset()
    monkeypatch.setattr(data_api_artifacts, "_database", lambda: database)
    monkeypatch.setattr(data_api_tasks, "_database", lambda: database)
    yield get_artifact_store()


@pytest.fixture
def owned_workspace(store: BaseArtifactStore) -> Iterator[tuple[Path, str]]:
    folder = Path(get_app_dir(f"users/alice/tasks/task-{uuid4().hex[:10]}"))
    workspace = workspace_for_task_folder(str(folder))
    yield folder, workspace
    shutil.rmtree(folder, ignore_errors=True)
    store.delete_workspaces([workspace])


def _break_commit(
    monkeypatch: pytest.MonkeyPatch, store: BaseArtifactStore, *, committed: bool, amend: bool = False
) -> None:
    method = "_update_artifact_content" if amend else "_write_prepared_batch"
    write = getattr(type(store), method)
    commit = Session.commit
    transaction = PgDatabase.transaction

    def broken_commit(session: Session) -> None:
        if committed:
            commit(session)
        raise ConnectionResetError("commit disconnected")

    @contextmanager
    def broken_transaction(database: PgDatabase) -> Iterator[PgTransaction]:
        with transaction(database) as tx:
            yield tx
            if not committed:
                raise ConnectionResetError("commit disconnected")
        raise ConnectionResetError("commit disconnected")

    def write_once(*args: Any, **kwargs: Any) -> Any:
        monkeypatch.setattr(type(store), method, write)
        with monkeypatch.context() as patch:
            patch.setattr(Session, "commit", broken_commit)
            patch.setattr(PgDatabase, "transaction", broken_transaction)
            return write(*args, **kwargs)

    monkeypatch.setattr(type(store), method, write_once)


@pytest.mark.parametrize("operation", ["put_text", "put_json_batch", "amend_text"])
@pytest.mark.parametrize("committed", [True, False])
def test_commit_disconnect(
    store: BaseArtifactStore,
    owned_workspace: tuple[Path, str],
    monkeypatch: pytest.MonkeyPatch,
    operation: str,
    committed: bool,
) -> None:
    folder, workspace = owned_workspace
    previous = store.put_text(workspace, "test.text", "a", "old")
    _break_commit(monkeypatch, store, committed=committed, amend=operation == "amend_text")
    with pytest.raises(ArtifactStoreError) as error:
        if operation == "put_text":
            store.put_text(workspace, "test.text", "a", "new")
        elif operation == "amend_text":
            store.amend_text(workspace, previous, "new", media_type="text/plain")
        else:
            store.put_json_batch(workspace, [("test.json", key, {"key": key}) for key in ("x", "y")])
    assert isinstance(error.value.__cause__, ConnectionResetError)
    head = store.head(workspace, "test.text", "a")
    assert head and store.read_text(head) == ("new" if committed and operation != "put_json_batch" else "old")
    if committed and operation == "put_json_batch":
        for key in ("x", "y"):
            item = store.head(workspace, "test.json", key)
            assert item and store.read_json(item) == {"key": key}
    rows = store.list_artifacts([workspace])
    assert {p for p in (folder / ".artifacts").rglob("*") if p.is_file()} == {
        folder / row.content_ref["path"] for row in rows if row.content_ref
    }


def test_staged_rollback_releases_its_unreferenced_file(
    store: BaseArtifactStore, owned_workspace: tuple[Path, str], monkeypatch: pytest.MonkeyPatch
) -> None:
    folder, workspace = owned_workspace
    _break_commit(monkeypatch, store, committed=False)
    with write_context(OpContext("run", "agent", staged_only=True)), pytest.raises(ArtifactStoreError) as error:
        store.put_text(workspace, "test.text", "a", "draft", status="staged")
    assert isinstance(error.value.__cause__, ConnectionResetError)
    assert not list(folder.rglob("v-*"))


def test_note_retry_after_lost_commit_receipt_preserves_snapshot(
    store: BaseArtifactStore,
    owned_workspace: tuple[Path, str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    folder, workspace = owned_workspace
    task = folder.name
    monkeypatch.setattr(note_helpers, "_use_object_storage", lambda: False)
    monkeypatch.setattr(note_helpers, "resolve_user_task_folder", lambda *args: str(folder))
    monkeypatch.setattr(note_store, "named_lock", lambda _name, timeout=None: nullcontext())
    note_store.save_note("alice", task, "first", source="import")
    _break_commit(monkeypatch, store, committed=True)
    with pytest.raises(note_store.NoteWriteError):
        note_store.save_note("alice", task, "second", source="edit")
    second = store.head(workspace, "note.final", "note")
    assert second
    note_store.save_note("alice", task, "second", source="edit")
    note_store.save_note("alice", task, "third", source="replace")
    snapshots = note_store.list_snapshots("alice", task)
    assert snapshots[0].id == second.id
    snapshot = note_store.read_snapshot("alice", task, second.id)
    assert snapshot and snapshot.content == "second"


def test_unknown_commit_with_unavailable_database(
    store: BaseArtifactStore,
    owned_workspace: tuple[Path, str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    folder, workspace = owned_workspace

    def offline(*args: Any) -> None:
        raise ConnectionError("database offline")

    _break_commit(monkeypatch, store, committed=False)
    monkeypatch.setattr(store, "release_content", offline)
    with pytest.raises(ArtifactStoreError) as error:
        store.put_text(workspace, "test.text", "a", "unconfirmed")
    assert isinstance(error.value.__cause__, ConnectionResetError)
    assert [p.read_text() for p in folder.rglob("v-*")] == ["unconfirmed"]


def test_prune_rechecks_candidates_and_protects_recovery_target(
    store: BaseArtifactStore,
    owned_workspace: tuple[Path, str],
) -> None:
    _, workspace = owned_workspace
    args = (workspace, "test.text", "a")
    store.put_text(*args, "old")
    store.put_text(*args, "good")
    store.put_text(*args, "candidate", status="staged")
    old, good, staged = store.history(*args)
    store.settle_staged(
        workspace,
        staged.id,
        accept=True,
        validation_report={"acceptance": {"passed": False}},
        expected_head_id=good.id,
        expected_head_sha256=(good.content_ref or {})["sha256"],
    )
    for stale in (
        replace(old, updated_at=old.updated_at - timedelta(days=1)),
        replace(old, status="rejected"),
        replace(old, content_ref={"path": ".artifacts/other"}),
    ):
        assert not store.prune_versions(workspace, [stale, staged]).artifact_ids
    result = store.prune_versions(workspace, store.history(*args))
    assert result.artifact_ids == {old.id}
    assert result.op_records == 1
    assert result.freed_bytes == len("old")
    assert [item.id for item in store.history(*args)] == [good.id, staged.id]
    assert store.read_text(good) == "good"
    assert store.read_text(staged) == "candidate"
    assert not store.prune_versions(workspace, [old]).artifact_ids


def _page_history(store: BaseArtifactStore, workspace: str) -> list[Artifact]:
    for value in ("first", "second"):
        store.put_json(workspace, "slides.page_analysis", "all_pages", {"page_001": {"summary": value}})
    return store.history(workspace, "slides.page_analysis", "all_pages")


def test_prune_after_undo_keeps_shared_content_and_marks_lineage(
    store: BaseArtifactStore,
    owned_workspace: tuple[Path, str],
) -> None:
    _, workspace = owned_workspace
    first, second = _page_history(store, workspace)
    undo_group(store.list_workspace_checkpoints(workspace)[1].group_id)
    restored = store.head(workspace, first.kind, first.key)
    assert restored and restored.version == 3
    result = store.prune_versions(workspace, [first, second])
    assert result.artifact_ids == {first.id}
    assert result.released
    assert result.op_records == 1 and result.freed_bytes == 0
    head = store.head(workspace, first.kind, first.key)
    assert head and head.updated_at == restored.updated_at
    assert isinstance(head.input_lineage, dict) and head.input_lineage["inputs"][0]["cleaned"]
    assert store.read_json(head) == {"page_001": {"summary": "first"}}
    assert {op.artifact_id for op in store.list_workspace_checkpoints(workspace)} == {second.id, head.id}


@pytest.mark.parametrize("action", ["rewind", "undo"])
def test_pruned_before_restore_is_unavailable(
    store: BaseArtifactStore,
    owned_workspace: tuple[Path, str],
    monkeypatch: pytest.MonkeyPatch,
    action: str,
) -> None:
    _, workspace = owned_workspace
    first, second = _page_history(store, workspace)
    records = store.list_workspace_checkpoints(workspace)
    write = type(store)._write_prepared_batch

    def prune_before_write(*args: Any, **kwargs: Any) -> list[Artifact]:
        assert store.prune_versions(workspace, [first]).artifact_ids == {first.id}
        return write(*args, **kwargs)

    monkeypatch.setattr(type(store), "_write_prepared_batch", prune_before_write)
    with pytest.raises(CheckpointUnavailable, match="target slides.page_analysis/all_pages v1 is no longer available"):
        if action == "rewind":
            rewind_checkpoint(records[0].id)
        else:
            undo_group(records[1].group_id)
    assert store.head(workspace, first.kind, first.key) == second


def test_blob_released_at_last_reference_and_repaired_during_write(
    store: BaseArtifactStore,
    owned_workspace: tuple[Path, str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _, workspace = owned_workspace
    for value in (b"shared", b"shared", b"current"):
        store.put_bytes(workspace, "test.blob", "a", value)
    first, second, _ = store.history(workspace, "test.blob", "a")
    assert store.prune_versions(workspace, [first]).freed_bytes == 0
    assert store.read_bytes(second) == b"shared"
    write = store._write_prepared_batch

    def prune_before_write(*args: Any, **kwargs: Any) -> list[Artifact]:
        assert store.prune_versions(workspace, [second]).freed_bytes == len(b"shared")
        assert store.read_bytes(second) is None
        return write(*args, **kwargs)

    monkeypatch.setattr(store, "_write_prepared_batch", prune_before_write)
    reused = store.put_bytes(workspace, "test.blob", "b", b"shared")
    assert store.read_bytes(reused) == b"shared"


def test_prune_preserves_frame_projection_and_original_until_last_reference(
    store: BaseArtifactStore,
    owned_workspace: tuple[Path, str],
) -> None:
    folder, workspace = owned_workspace
    path = folder / "frames" / "frame.png"
    assert UniversalFileHandler.write_bytes(str(path), b"image")
    for relative in ("frames/frame.png", "frames\\frame.png"):
        store.put_bytes(workspace, "recording.frame", "a", b"one", metadata={"file": relative}, status="staged")
    first, second = store.history(workspace, "recording.frame", "a")
    assert store.prune_versions(workspace, [first]).freed_bytes == 0
    assert UniversalFileHandler.exists(str(path))
    original = store.put_references(
        workspace, [ReferenceArtifact("source.file", "a", "frames/frame.png", status="staged")]
    )[0]
    assert store.prune_versions(workspace, [second]).freed_bytes == len(b"one")
    assert store.prune_versions(workspace, [original]).freed_bytes == 0
    assert UniversalFileHandler.read_bytes(str(path)) == b"image"


def test_reuse_rechecks_path_after_amendment(
    store: BaseArtifactStore,
    owned_workspace: tuple[Path, str],
) -> None:
    _, workspace = owned_workspace
    first = store.put_text(workspace, "test.text", "a", "first")
    assert first.content_ref
    prepared = PreparedArtifact(first.kind, first.key, first.content_ref, first.schema_version, reused_from=first.id)
    amended = store.amend_text(workspace, first, "second", media_type="text/plain")
    with pytest.raises(ArtifactContentGone):
        store._write_prepared_batch(workspace, [prepared])
    assert store.head(workspace, first.kind, first.key) == amended


def test_prune_reports_committed_rows_when_release_fails(
    store: BaseArtifactStore,
    owned_workspace: tuple[Path, str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _, workspace = owned_workspace
    first = store.put_text(workspace, "test.text", "a", "first", status="staged")

    visible_during_release: list[list[Artifact]] = []

    def offline(*args: Any) -> None:
        visible_during_release.append(store.list_artifacts([workspace]))
        raise ConnectionError("database offline")

    monkeypatch.setattr(store, "release_content", offline)
    result = store.prune_versions(workspace, [first])
    assert visible_during_release == [[]]
    assert result.artifact_ids == {first.id}
    assert not result.released
    assert result.op_records == 1 and result.freed_bytes == 0
    assert store.list_workspace_checkpoints(workspace) == []
    assert store.read_text(first) == "first"


@pytest.mark.parametrize(
    ("method", "failure"),
    [
        ("getsize", OSError("metadata unavailable")),
        ("getsize", None),
        ("remove", OSError("storage unavailable")),
        ("remove", False),
    ],
)
def test_release_counts_only_successfully_removed_files(
    store: BaseArtifactStore,
    owned_workspace: tuple[Path, str],
    monkeypatch: pytest.MonkeyPatch,
    method: str,
    failure: OSError | bool | None,
) -> None:
    folder, workspace = owned_workspace
    paths = ["frames/fail.png", "frames/ok.png"]
    for path in paths:
        assert UniversalFileHandler.write_bytes(str(folder / path), b"image")
    original = getattr(UniversalFileHandler, method)

    def fail_one(path: str, **kwargs: Any) -> int | None:
        if path.endswith("/ok.png"):
            return original(path, **kwargs)
        if isinstance(failure, OSError):
            raise failure
        return failure

    monkeypatch.setattr(UniversalFileHandler, method, fail_one)
    assert store.release_content(workspace, paths + paths) == (len(b"image"), False)
    assert [UniversalFileHandler.exists(str(folder / path)) for path in paths] == [True, False]
