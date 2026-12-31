"""ArtifactStore contract tests on both persistence backends."""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Barrier

import pytest
from sqlalchemy import text

from app.core.config import settings
from app.core.db import engine
from app.kernel.artifact_legacy import ensure_task_artifacts
from app.kernel.artifact_schemas import ArtifactSchemaError
from app.kernel.artifacts import (
    ArtifactContentChanged,
    ArtifactHeadChanged,
    ArtifactStoreError,
    ArtifactWriteForbidden,
    BytesArtifact,
    OpContext,
    PreparedArtifact,
    ReferenceArtifact,
    best_effort_record,
    get_artifact_store,
    pin_source_references,
    purge_artifact_kind,
    read_json_artifact,
    resolve_op_context,
    workspace_for_path,
    write_context,
)
from app.persistence import artifacts as data_api_artifacts
from app.shared.path_helper import UniversalFileHandler
from tests.notes.data_api_scratch import scratch_database
from tests.pdf_factory import Page, make_pdf

pytestmark = pytest.mark.skipif(engine.dialect.name != "postgresql", reason="artifact tests run on PostgreSQL")


def _clean_sql():
    with engine.begin() as connection:
        connection.execute(text("TRUNCATE artifacts, artifact_heads CASCADE"))


@pytest.fixture(scope="module")
def data_api_database():
    with scratch_database("test_artifacts_data_api", "artifacts, artifact_heads") as database:
        yield database


@pytest.fixture(params=["sqlalchemy", "data_api"])
def store(request, monkeypatch):
    if request.param == "sqlalchemy":
        monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "sqlalchemy")
        _clean_sql()
        yield get_artifact_store()
        _clean_sql()
        return
    monkeypatch.setattr(settings, "PERSISTENCE_BACKEND", "data_api")
    database = request.getfixturevalue("data_api_database")
    database.reset()
    monkeypatch.setattr(data_api_artifacts, "_database", lambda: database)
    yield get_artifact_store()


@pytest.fixture
def task_workspace(tmp_path):
    folder = tmp_path / "users" / "alice" / "tasks" / "task-1"
    folder.mkdir(parents=True)
    return str(folder), workspace_for_path(str(folder))


def test_version_increment_head_movement_and_immutable_versions(store, task_workspace):
    folder, workspace = task_workspace
    first = store.put_json(workspace, "note.outline", "outline", {"title": "one"})
    assert (first.version, first.status) == (1, "accepted")
    assert store.head(workspace, "note.outline", "outline").version == 1

    second = store.put_json(workspace, "note.outline", "outline", {"title": "two"})
    assert (second.version, second.status) == (2, "accepted")
    head = store.head(workspace, "note.outline", "outline")
    assert head.version == 2
    history = store.history(workspace, "note.outline", "outline")
    assert [item.version for item in history] == [1, 2]
    assert history[0].status == "superseded"
    assert history[1].status == "accepted"

    assert store.read_json(history[0]) == {"title": "one"}
    assert store.read_json(history[1]) == {"title": "two"}

    rejected = store.put_text(
        workspace, "note.outline", "outline", "bad", status="rejected"
    )
    assert (rejected.version, rejected.status) == (3, "rejected")
    assert store.head(workspace, "note.outline", "outline").version == 2

    staged = store.put_text(workspace, "note.outline", "outline", "later", status="staged")
    assert (staged.version, staged.status) == (4, "staged")
    assert store.head(workspace, "note.outline", "outline").version == 2
    assert store.get(workspace, "note.outline", "outline", 4).status == "staged"
    assert len([path for path in (Path(folder) / ".artifacts").rglob("*") if path.is_file()]) == 4


def _accept(store, staged, head=None):
    return store.settle_staged(
        staged.workspace,
        staged.id,
        accept=True,
        validation_report={"ok": True},
        expected_head_id=head.id if head else None,
        expected_head_sha256=head.content_ref["sha256"] if head else None,
    )


@pytest.mark.parametrize("first", [True, False])
def test_settle_and_revert_preserve_versions_and_checkpoints(store, task_workspace, first):
    _, workspace = task_workspace
    key = (workspace, "note.final", "note")
    old = None if first else store.put_text(*key, "old", validation_report={"file_name": "original.md"})
    staged = store.put_text(*key, "new", status="staged")
    checkpoints = store.list_workspace_checkpoints(workspace)

    accepted = _accept(store, staged, old)
    assert accepted == store.head(*key)
    assert (accepted.id, accepted.status, accepted.validation_report) == (staged.id, "accepted", {"ok": True})
    if old:
        assert store.get(*key, old.version).status == "superseded"

    report = {"error": "projection failed"}
    restored = store.revert_settled(
        workspace, accepted.id, previous_id=old.id if old else None, validation_report=report
    )
    assert restored == store.head(*key)
    if old:
        assert restored.id == old.id
        assert restored.status == "accepted"
        assert restored.validation_report == old.validation_report
        assert store.read_text(restored) == "old"
    else:
        assert restored is None
    rejected = store.get(*key, staged.version)
    assert (rejected.status, rejected.validation_report) == ("rejected", report)
    assert store.list_workspace_checkpoints(workspace) == checkpoints
    with pytest.raises(ArtifactHeadChanged) as conflict:
        store.revert_settled(workspace, staged.id, previous_id=None)
    assert conflict.value.head == restored


def test_reject_ignores_expected_head_and_only_staged_can_settle(store, task_workspace):
    _, workspace = task_workspace
    key = (workspace, "note.final", "note")
    head = store.put_text(*key, "old")
    staged = store.put_text(*key, "invalid", status="staged")
    report = {"ok": False}
    rejected = store.settle_staged(workspace, staged.id, accept=False, validation_report=report)
    assert rejected == store.get(*key, staged.version)
    assert (rejected.status, rejected.validation_report) == ("rejected", report)
    with pytest.raises(ArtifactStoreError, match="staged"):
        _accept(store, rejected, head)
    with pytest.raises(ArtifactStoreError, match="staged"):
        store.settle_staged(workspace, head.id, accept=False, validation_report=None)
    assert store.head(*key) == head
    assert store.history(*key) == [head, rejected]


@pytest.mark.parametrize("change", ["replace", "amend", "retire", "create"])
def test_head_change_preserves_staged_and_returns_current_head(store, task_workspace, change):
    _, workspace = task_workspace
    key = (workspace, "note.final", "note")
    old = None if change == "create" else store.put_text(*key, "original")
    staged = store.put_text(*key, "candidate", status="staged")
    if change == "amend":
        current = store.amend_text(workspace, old, "edited", media_type="text/markdown")
    elif change == "retire":
        store.supersede_head(*key)
        current = None
    else:
        current = store.put_text(*key, "original")
    with pytest.raises(ArtifactHeadChanged) as conflict:
        _accept(store, staged, old)
    assert conflict.value.head == current == store.head(*key)
    assert store.get(*key, staged.version) == staged


def test_concurrent_settlements_share_one_expected_head(store, task_workspace):
    _, workspace = task_workspace
    key = (workspace, "note.final", "note")
    old = store.put_text(*key, "original")
    candidates = [store.put_text(*key, body, status="staged") for body in ("one", "two")]
    barrier = Barrier(2)

    def settle(staged):
        barrier.wait(timeout=5)
        try:
            return _accept(store, staged, old)
        except ArtifactHeadChanged as conflict:
            return conflict

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(settle, candidates))
    head = store.head(*key)
    assert results.count(head) == 1
    assert [result.head for result in results if isinstance(result, ArtifactHeadChanged)] == [head]
    assert sorted(item.status for item in store.history(*key)) == ["accepted", "staged", "superseded"]


def test_revert_checks_current_head_and_previous_key_atomically(store, task_workspace):
    _, workspace = task_workspace
    key = (workspace, "note.final", "note")
    other = store.put_text(workspace, "note.final", "other", "other")
    store.supersede_head(workspace, other.kind, other.key)
    staged = store.put_text(*key, "candidate", status="staged")
    with pytest.raises(ArtifactStoreError):
        store.settle_staged(workspace + "-other", staged.id, accept=False, validation_report=None)
    accepted = _accept(store, staged)
    with pytest.raises(ArtifactStoreError):
        store.revert_settled(workspace, accepted.id, previous_id=other.id)
    assert store.head(*key) == accepted
    current = store.put_text(*key, "new")
    with pytest.raises(ArtifactHeadChanged) as conflict:
        store.revert_settled(workspace, accepted.id, previous_id=None)
    assert conflict.value.head == current == store.head(*key)
    assert store.get(*key, accepted.version).status == "superseded"


def test_staged_only_rejects_head_changes_before_writing_files(store, task_workspace):
    folder, workspace = task_workspace
    key = (workspace, "note.outline", "outline")
    original = store.put_text(*key, "original")

    def files():
        return {path: path.read_bytes() for path in Path(folder).rglob("*") if path.is_file()}

    before = files()
    with write_context(OpContext("run", "agent", staged_only=True)):
        explicit = resolve_op_context(producer=None, writer_type="user", writer_id="alice", run_id=None, group_id=None)
        assert explicit.staged_only
        with pytest.raises(ArtifactWriteForbidden):
            store.put_text(*key, "changed", writer_type="user")
        with pytest.raises(ArtifactWriteForbidden):
            store.put_json(*key, {"title": "changed"})
        with pytest.raises(ArtifactWriteForbidden):
            store.put_bytes(*key, b"changed")
        with pytest.raises(ArtifactWriteForbidden):
            store.put_bytes_batch(
                workspace,
                [
                    BytesArtifact("slides.pages", "first", b"one", status="staged"),
                    BytesArtifact("slides.pages", "second", b"two"),
                ],
            )
        with pytest.raises(ArtifactWriteForbidden):
            store.put_references(workspace, [ReferenceArtifact("source", "file", "source.pdf")])
        with pytest.raises(ArtifactWriteForbidden):
            store.amend_text(workspace, original, "changed", media_type="text/plain")
        with pytest.raises(ArtifactWriteForbidden):
            store.supersede_head(*key)
        with write_context(OpContext("user", "alice")), pytest.raises(ArtifactWriteForbidden):
            best_effort_record("baseline", lambda: store.put_text(*key, "baseline"))
        assert files() == before
        staged = store.put_text(*key, "draft", status="staged")
    assert staged.status == "staged" and staged.version == 2
    assert store.read_text(staged) == "draft"
    assert store.head(*key).id == original.id


def test_staged_only_keeps_heads_through_batch_and_cleanup(store, task_workspace):
    _, workspace = task_workspace
    key = (workspace, "note.final", "note")
    original = store.put_text(*key, "original")
    with write_context(OpContext("run", "agent", staged_only=True)):
        with pytest.raises(ArtifactWriteForbidden):
            store._write_prepared_batch(workspace, [PreparedArtifact("note.final", "note", original.content_ref, 1)])
        with pytest.raises(ArtifactWriteForbidden):
            store.delete_artifacts(workspace, [original.id])
        with pytest.raises(ArtifactWriteForbidden):
            store.prune_versions(workspace, [original])
        with pytest.raises(ArtifactWriteForbidden):
            store.release_content(workspace, ["note.md"])
        with pytest.raises(ArtifactWriteForbidden):
            store.delete_workspaces([workspace])
        assert store.head(*key) == original
        staged = store.put_text(*key, "candidate", status="staged")
        accepted = _accept(store, staged, original)
        assert store.head(*key) == accepted
        store.revert_settled(workspace, accepted.id, previous_id=original.id)
        assert store.head(*key).id == original.id


def test_supersede_head_retires_current_version_without_a_new_artifact(store, task_workspace):
    _folder, workspace = task_workspace
    first = store.put_json(workspace, "note.outline", "outline", {"title": "one"})

    retired = store.supersede_head(workspace, "note.outline", "outline")

    assert retired is not None
    assert retired.id == first.id
    assert retired.status == "superseded"
    assert store.head(workspace, "note.outline", "outline") is None
    assert store.list_heads(workspace) == []
    history = store.history(workspace, "note.outline", "outline")
    assert [(item.version, item.status) for item in history] == [(1, "superseded")]
    assert store.read_json(history[0]) == {"title": "one"}
    assert store.supersede_head(workspace, "note.outline", "outline") is None

    second = store.put_json(workspace, "note.outline", "outline", {"title": "two"})
    assert (second.version, second.status) == (2, "accepted")
    assert store.head(workspace, "note.outline", "outline").version == 2


def test_binary_content_hash_dedup(store, task_workspace):
    folder, workspace = task_workspace
    one = store.put_bytes(workspace, "slides.pages", "page_001", b"same-image-bytes", media_type="image/png")
    two = store.put_bytes(workspace, "slides.pages", "page_002", b"same-image-bytes", media_type="image/png")

    assert one.content_ref["deduplicated"] is False
    assert two.content_ref["deduplicated"] is True
    assert one.content_ref["path"] == two.content_ref["path"]
    blob_files = [path for path in (Path(folder) / ".artifacts" / "blobs").rglob("*") if path.is_file()]
    assert len(blob_files) == 1
    assert store.read_bytes(one) == b"same-image-bytes"
    assert store.read_bytes(two) == b"same-image-bytes"


def test_workspace_isolation_hides_other_users_and_tasks(store, tmp_path):
    alice = tmp_path / "users" / "alice" / "tasks" / "task-1"
    bob = tmp_path / "users" / "bob" / "tasks" / "task-1"
    other_task = tmp_path / "users" / "alice" / "tasks" / "task-2"
    for folder in (alice, bob, other_task):
        folder.mkdir(parents=True)
    alice_ws = workspace_for_path(str(alice))
    bob_ws = workspace_for_path(str(bob))
    other_ws = workspace_for_path(str(other_task))

    store.put_json(alice_ws, "note.outline", "outline", {"owner": "alice"})

    assert store.head(bob_ws, "note.outline", "outline") is None
    assert store.get(bob_ws, "note.outline", "outline", 1) is None
    assert store.history(bob_ws, "note.outline", "outline") == []
    assert store.list_heads(bob_ws) == []
    assert store.head(other_ws, "note.outline", "outline") is None
    assert store.list_heads(alice_ws)[0].key == "outline"


def test_concurrent_writes_same_key_get_distinct_versions(store, task_workspace):
    _folder, workspace = task_workspace

    def write(index: int):
        return store.put_json(workspace, "note.outline", "outline", {"writer": index})

    with ThreadPoolExecutor(max_workers=5) as pool:
        results = list(pool.map(write, range(5)))

    assert sorted(item.version for item in results) == [1, 2, 3, 4, 5]
    history = store.history(workspace, "note.outline", "outline")
    assert [item.version for item in history] == [1, 2, 3, 4, 5]
    assert {store.read_json(item)["writer"] for item in history} == set(range(5))
    head = store.head(workspace, "note.outline", "outline")
    assert head.version == 5
    assert head.status == "accepted"
    assert [item.status for item in history[:4]] == ["superseded"] * 4


def test_invalid_payload_for_known_schema_is_rejected(store, task_workspace):
    _folder, workspace = task_workspace
    with pytest.raises(ArtifactSchemaError):
        store.put_json(workspace, "note.outline", "outline", "not-json-object?")
    # A JSON array is valid for outline; use a malformed transcript instead.
    with pytest.raises(ArtifactSchemaError):
        store.put_json(workspace, "recording.transcript", "transcript", {"format": "vtt"})
    assert store.history(workspace, "recording.transcript", "transcript") == []


def test_legacy_task_directory_registers_and_migrates_on_read(store, task_workspace):
    folder, workspace = task_workspace
    slides = Path(folder) / "slides_img"
    slides.mkdir()
    (slides / "page_001.png").write_bytes(b"png-1")
    (slides / "page_002.png").write_bytes(b"png-1")
    (slides / "all_pages.json").write_text(
        json.dumps({"page_001": "first page", "page_002": {"description": "second page"}}),
        encoding="utf-8",
    )
    (slides / "page_001.json").write_text(
        json.dumps({"detailed_markdown": "first page"}),
        encoding="utf-8",
    )
    frames = Path(folder) / "frames"
    frames.mkdir()
    (frames / "frame_00_30.jpg").write_bytes(b"jpg-1")
    (frames / "all_pages.json").write_text(json.dumps({"frame_00_30": "frame text"}), encoding="utf-8")
    (frames / "frame_00_30.json").write_text(json.dumps({"detailed_markdown": "frame text"}), encoding="utf-8")
    (Path(folder) / "transcription.vtt").write_text(
        "WEBVTT\n\n00:00.000 --> 00:01.000\nhello\n", encoding="utf-8"
    )
    (Path(folder) / "note.md").write_text("# Legacy note\n", encoding="utf-8")

    counts = ensure_task_artifacts(folder)
    assert counts["slides.pages"] == 2
    assert counts["slides.page_analysis"] == 1
    assert [artifact.key for artifact in store.list_heads(workspace, kind="slides.page_analysis")] == ["all_pages"]
    assert counts["recording.frame"] == 1
    assert counts["recording.frames"] == 2
    assert [artifact.key for artifact in store.list_heads(workspace, kind="recording.page_analysis")] == ["all_pages"]
    assert counts["recording.transcript"] == 1
    assert counts["note.final"] == 1

    # Binary pages were deduplicated even though they are separate artifacts.
    page_one = store.head(workspace, "slides.pages", "page_001")
    page_two = store.head(workspace, "slides.pages", "page_002")
    assert page_one.content_ref["path"] == page_two.content_ref["path"]

    analysis = store.head(workspace, "slides.page_analysis", "all_pages")
    assert analysis.schema_version == 0
    migrated_artifact, payload = read_json_artifact(folder, "slides.page_analysis", "all_pages")
    assert payload["page_001"]["detailed_markdown"] == "first page"
    assert payload["page_002"]["detailed_markdown"] == "second page"
    assert migrated_artifact.version == 2
    assert migrated_artifact.schema_version == 1
    # The original legacy file stays readable in place.
    assert json.loads((slides / "all_pages.json").read_text(encoding="utf-8"))["page_001"] == "first page"
    assert store.head(workspace, "slides.page_analysis", "all_pages").version == 2

    _transcript_artifact, transcript = read_json_artifact(folder, "recording.transcript", "transcript")
    assert transcript["format"] == "vtt"
    assert "hello" in transcript["content"]
    transcript_head = store.head(workspace, "recording.transcript", "transcript")
    assert transcript_head.version == 2
    assert transcript_head.schema_version == 1

    final = store.head(workspace, "note.final", "note")
    assert store.read_text(final) == "# Legacy note\n"
    assert final.validation_report["file_name"] == "note.md"


def test_batch_write_allocates_versions_and_statuses(store, task_workspace):
    _folder, workspace = task_workspace
    first = store.put_json(workspace, "note.outline", "outline", {"v": 1})
    assert first.version == 1
    written = store._write_prepared_batch(
        workspace,
        [
            store_prepared("note.outline", "outline", {"v": 2}, status="staged"),
            store_prepared("note.outline", "outline", {"v": 3}, status="rejected"),
            store_prepared("note.outline", "outline", {"v": 4}, status="accepted"),
        ],
    )
    assert [item.version for item in written] == [2, 3, 4]
    assert [item.status for item in written] == ["staged", "rejected", "accepted"]
    assert store.head(workspace, "note.outline", "outline").version == 4
    history = store.history(workspace, "note.outline", "outline")
    assert [(item.version, item.status) for item in history] == [
        (1, "superseded"),
        (2, "staged"),
        (3, "rejected"),
        (4, "accepted"),
    ]


def test_guard_failure_rolls_back_version_content_and_guard_writes(store, task_workspace):
    folder, workspace = task_workspace
    key = (workspace, "note.final", "note")
    original = store.put_text(*key, "original")
    content_dir = Path(folder) / ".artifacts" / "structured" / "note.final" / "note"
    before = sorted(content_dir.iterdir())
    probe = f"guard-{uuid.uuid4().hex}"

    def reject(transaction):
        transaction.execute(
            "INSERT INTO op_records (id, workspace, artifact_id, artifact_kind, artifact_key, "
            "version_after, writer_type, writer_id, group_id, created_at) "
            "VALUES (:id, :workspace, 'artifact', 'note.final', 'note', 9, 'user', 'alice', 'guard', CURRENT_TIMESTAMP)",
            {"id": probe, "workspace": workspace},
        )
        raise ArtifactStoreError("guard rejected")

    with pytest.raises(ArtifactStoreError, match="guard rejected"):
        store.put_text(*key, "rejected", guard=reject)

    assert store.history(*key) == [original]
    assert store.head(*key) == original
    assert sorted(content_dir.iterdir()) == before
    assert probe not in {record.id for record in store.list_op_records([workspace])}


def test_reference_artifacts_point_at_original_files_without_copying(store, task_workspace):
    from app.kernel.artifacts import ReferenceArtifact

    folder, workspace = task_workspace
    deck = b"%PDF-1.4 deck"
    sha256 = hashlib.sha256(deck).hexdigest()
    Path(folder, "slides.pdf").write_bytes(deck)
    artifact = store.put_references(
        workspace,
        [
            ReferenceArtifact(
                kind="source.slides",
                key="slides.pdf",
                path="slides.pdf",
                media_type="application/pdf",
                size=len(deck),
                sha256=sha256,
                producer="user",
            )
        ],
    )[0]

    assert artifact.content_ref["type"] == "reference"
    assert artifact.content_ref["path"] == "slides.pdf"
    assert artifact.content_ref["sha256"] == sha256
    assert artifact.content_ref["size"] == len(deck)
    assert store.read_bytes(artifact) == deck
    assert not (Path(folder) / ".artifacts").exists()


def test_internal_content_path_is_restricted_to_artifacts_directory(tmp_path, task_workspace):
    from app.kernel.artifacts import Artifact, ArtifactStoreError

    folder, workspace = task_workspace
    (Path(folder) / "outside.txt").write_text("secret", encoding="utf-8")
    artifact = Artifact(
        id="1",
        workspace=workspace,
        kind="note.final",
        key="note",
        version=1,
        content_ref={"type": "structured", "path": "outside.txt"},
        schema_version=1,
        status="accepted",
    )
    store = get_artifact_store()
    with pytest.raises(ArtifactStoreError):
        store.read_text(artifact)
    escaped = Artifact(
        id="2",
        workspace=workspace,
        kind="note.final",
        key="note",
        version=1,
        content_ref={"type": "structured", "path": ".artifacts/../../outside.txt"},
        schema_version=1,
        status="accepted",
    )
    with pytest.raises(ArtifactStoreError):
        store.read_text(escaped)


def test_bytes_batch_writes_unique_blobs_once(store, task_workspace):
    from app.kernel.artifacts import BytesArtifact

    folder, workspace = task_workspace
    artifacts = store.put_bytes_batch(
        workspace,
        [
            BytesArtifact(kind="slides.pages", key="page_001", data=b"same", media_type="image/png"),
            BytesArtifact(kind="slides.pages", key="page_002", data=b"same", media_type="image/png"),
            BytesArtifact(kind="slides.pages", key="page_003", data=b"other", media_type="image/png"),
        ],
    )
    assert [item.key for item in artifacts] == ["page_001", "page_002", "page_003"]
    assert artifacts[0].content_ref["path"] == artifacts[1].content_ref["path"]
    assert artifacts[0].content_ref["deduplicated"] is False
    assert artifacts[1].content_ref["deduplicated"] is True
    assert artifacts[2].content_ref["path"] != artifacts[0].content_ref["path"]
    assert store.read_bytes(artifacts[2]) == b"other"


def store_prepared(kind: str, key: str, payload: object, *, status: str = "accepted"):
    import json

    from app.kernel.artifacts import PreparedArtifact

    body = json.dumps(payload, ensure_ascii=False, indent=2, sort_keys=True)
    return PreparedArtifact(
        kind=kind,
        key=key,
        content_ref={
            "type": "structured",
            "path": f".artifacts/structured/{kind}/{key}/v-test.json",
            "sha256": "b" * 64,
            "size": len(body),
            "media_type": "application/json; charset=utf-8",
        },
        schema_version=1,
        status=status,
    )


def test_legacy_paper_directory_does_not_register_note_final(store, task_workspace):
    folder, workspace = task_workspace
    Path(folder, "paper_reader_metadata.json").write_text("{}", encoding="utf-8")
    Path(folder, "paper.pdf").write_bytes(b"%PDF-1.4 paper")
    Path(folder, "paper.json").write_text(
        json.dumps({"pdf_info": [{"page_idx": 0, "page_size": [612, 792], "para_blocks": []}]}),
        encoding="utf-8",
    )
    Path(folder, "note.md").write_text("# Paper markdown\n", encoding="utf-8")

    counts = ensure_task_artifacts(folder)

    assert "note.final" not in counts
    assert store.head(workspace, "note.final", "note") is None
    assert store.head(workspace, "source.paper", "paper.pdf") is not None
    assert store.head(workspace, "paper.layout", "paper.json") is not None


def test_delete_workspaces_removes_only_requested_workspaces(store, tmp_path):
    alice = tmp_path / "users" / "alice" / "tasks" / "task-1"
    bob = tmp_path / "users" / "bob" / "tasks" / "task-1"
    alice.mkdir(parents=True)
    bob.mkdir(parents=True)
    alice_ws = workspace_for_path(str(alice))
    bob_ws = workspace_for_path(str(bob))
    store.put_json(alice_ws, "note.outline", "outline", {"a": 1})
    store.put_json(bob_ws, "note.outline", "outline", {"b": 1})

    deleted = store.delete_workspaces([alice_ws])

    assert deleted == 1
    assert store.list_heads(alice_ws) == []
    assert store.history(alice_ws, "note.outline", "outline") == []
    assert store.head(bob_ws, "note.outline", "outline") is not None


def test_ensure_task_artifacts_skips_directory_scan_when_source_head_exists(store, task_workspace, monkeypatch):
    from app.kernel import artifact_legacy
    from app.shared.path_helper import UniversalFileHandler

    folder, workspace = task_workspace
    Path(folder, "deck.pdf").write_bytes(b"%PDF-1.4")
    ensure_task_artifacts(folder)
    assert store.head(workspace, "source.slides", "deck.pdf") is not None

    def unexpected_scan(_folder):
        raise AssertionError("legacy directory scan must be skipped when marker heads exist")

    monkeypatch.setattr(UniversalFileHandler, "list_tree", unexpected_scan)
    assert artifact_legacy.ensure_task_artifacts(folder) == {}


@pytest.mark.parametrize("damaged", [False, True])
def test_ensure_task_artifacts_skips_manifest_hash_copies(store, task_workspace, damaged):
    folder, workspace = task_workspace
    old_hash = hashlib.sha256(b"deck.pdf").hexdigest()[:8]
    hash_copy = f"{old_hash}.pdf"
    Path(folder, "deck.pdf").write_bytes(b"%PDF-1.4 deck")
    Path(folder, hash_copy).write_bytes(b"%PDF-1.4 deck")
    Path(folder, "pdf_manifest.json").write_text(
        "broken" if damaged else json.dumps({old_hash: {"original_name": "deck.pdf", "hash_name": hash_copy, "pages": 1}}),
        encoding="utf-8",
    )

    counts = ensure_task_artifacts(folder)

    assert counts["source.slides"] == 1
    assert store.head(workspace, "source.slides", "deck.pdf") is not None
    assert store.head(workspace, "source.slides", hash_copy) is None


def test_ensure_task_artifacts_backfills_sources_when_only_outputs_exist(store, task_workspace):
    from app.document_parsing.sidenote_handler import record_slide_page_analysis
    from app.kernel.artifact_legacy import record_slide_pages

    folder, workspace = task_workspace
    Path(folder, "deck.pdf").write_bytes(b"%PDF-1.4 slides")
    slides = Path(folder, "slides_img")
    slides.mkdir()
    (slides / "page_001.png").write_bytes(b"page-1")
    (slides / "all_pages.json").write_text(
        json.dumps({"page_001": {"detailed_markdown": "page 1"}}), encoding="utf-8"
    )
    record_slide_pages(folder)
    record_slide_page_analysis(folder, {"page_001": {"detailed_markdown": "page 1"}})
    assert store.head(workspace, "source.slides", "deck.pdf") is None

    counts = ensure_task_artifacts(folder)

    assert counts["source.slides"] == 1
    artifact = store.head(workspace, "source.slides", "deck.pdf")
    assert artifact is not None
    assert artifact.content_ref["type"] == "reference"
    assert artifact.content_ref["sha256"]
    assert artifact.content_ref["size"] == len(b"%PDF-1.4 slides")


def test_reference_read_detects_changed_content_size(store, task_workspace):
    from app.kernel.artifacts import ArtifactContentChanged, ReferenceArtifact

    folder, workspace = task_workspace
    Path(folder, "deck.pdf").write_bytes(b"original")
    artifact = store.put_references(
        workspace,
        [
            ReferenceArtifact(
                kind="source.slides",
                key="deck.pdf",
                path="deck.pdf",
                media_type="application/pdf",
                size=len(b"original"),
                sha256=hashlib.sha256(b"original").hexdigest(),
            )
        ],
    )[0]
    Path(folder, "deck.pdf").write_bytes(b"replacement-with-different-size")

    with pytest.raises(ArtifactContentChanged, match="changed size"):
        store.read_bytes(artifact)


def test_reference_read_detects_same_size_replacement_and_reads_new_version(store, task_workspace):
    from app.kernel.artifacts import ArtifactContentChanged, ReferenceArtifact

    folder, workspace = task_workspace
    old_bytes, new_bytes = b"old-deck", b"new-deck"
    assert len(old_bytes) == len(new_bytes)
    Path(folder, "deck.pdf").write_bytes(old_bytes)
    old = store.put_references(
        workspace,
        [
            ReferenceArtifact(
                kind="source.slides",
                key="deck.pdf",
                path="deck.pdf",
                media_type="application/pdf",
                size=len(old_bytes),
                sha256=hashlib.sha256(old_bytes).hexdigest(),
            )
        ],
    )[0]
    Path(folder, "deck.pdf").write_bytes(new_bytes)
    new = store.put_references(
        workspace,
        [
            ReferenceArtifact(
                kind="source.slides",
                key="deck.pdf",
                path="deck.pdf",
                media_type="application/pdf",
                size=len(new_bytes),
                sha256=hashlib.sha256(new_bytes).hexdigest(),
            )
        ],
    )[0]

    with pytest.raises(ArtifactContentChanged, match="changed content"):
        store.read_bytes(old)
    assert store.read_bytes(new) == new_bytes


def test_reference_read_allows_unchanged_old_version_with_matching_sha256(store, task_workspace):
    from app.kernel.artifacts import ReferenceArtifact

    folder, workspace = task_workspace
    deck = b"unchanged"
    sha256 = hashlib.sha256(deck).hexdigest()
    Path(folder, "deck.pdf").write_bytes(deck)
    entries = [
        ReferenceArtifact(
            kind="source.slides",
            key="deck.pdf",
            path="deck.pdf",
            media_type="application/pdf",
            size=len(deck),
            sha256=sha256,
        )
    ]
    old, new = store.put_references(workspace, entries + entries)

    assert store.read_bytes(old) == deck
    assert store.read_bytes(new) == deck


def test_reference_without_sha256_rejects_old_version_when_newer_version_shares_path(store, task_workspace):
    from app.kernel.artifacts import ArtifactContentChanged, ReferenceArtifact

    folder, workspace = task_workspace
    old_bytes, new_bytes = b"old-deck", b"new-deck"
    Path(folder, "deck.pdf").write_bytes(old_bytes)
    old = store.put_references(
        workspace,
        [
            ReferenceArtifact(
                kind="source.slides",
                key="deck.pdf",
                path="deck.pdf",
                media_type="application/pdf",
                size=len(old_bytes),
            )
        ],
    )[0]
    assert store.read_bytes(old) == old_bytes
    Path(folder, "deck.pdf").write_bytes(new_bytes)
    new = store.put_references(
        workspace,
        [
            ReferenceArtifact(
                kind="source.slides",
                key="deck.pdf",
                path="deck.pdf",
                media_type="application/pdf",
                size=len(new_bytes),
            )
        ],
    )[0]

    with pytest.raises(ArtifactContentChanged, match="cannot be proven unchanged"):
        store.read_bytes(old)
    assert store.read_bytes(new) == new_bytes


def test_pin_source_preserves_only_matching_versions(store, task_workspace):
    folder, workspace = task_workspace
    path = Path(folder, "deck.pdf")
    path.write_bytes(b"other")
    ref = ReferenceArtifact("source.slides", "deck", "deck.pdf", size=5)
    store.put_references(workspace, [ref])
    alias = ReferenceArtifact("source.paper", "paper", ref.path)
    mismatch = ReferenceArtifact("source.slides", "different", ref.path, size=6)
    store.put_references(workspace, [ref, alias, mismatch])
    store.supersede_head(workspace, alias.kind, alias.key)

    pin_source_references(workspace, ref.path)
    first, current = store.history(workspace, ref.kind, ref.key)
    (retired,) = store.history(workspace, alias.kind, alias.key)
    assert "sha256" not in first.content_ref
    assert "sha256" not in store.head(workspace, mismatch.kind, mismatch.key).content_ref
    assert store.read_bytes(current) == store.read_bytes(retired) == b"other"
    path.write_bytes(b"third")
    pin_source_references(workspace, ref.path)
    for item in (first, current, retired):
        with pytest.raises(ArtifactContentChanged):
            store.read_bytes(store.get(workspace, item.kind, item.key, item.version))


def test_pin_source_skips_file_without_pending_references(store, task_workspace, monkeypatch):
    _, workspace = task_workspace
    ref = ReferenceArtifact("source.slides", "deck", "deck.pdf")
    store.put_references(workspace, [ref, ReferenceArtifact(ref.kind, ref.key, ref.path, sha256="a" * 64)])

    def unexpected_read(*args, **kwargs):
        pytest.fail("Read a source with no pending references")

    monkeypatch.setattr(UniversalFileHandler, "hash_file", unexpected_read)
    monkeypatch.setattr(UniversalFileHandler, "read_bytes", unexpected_read)
    pin_source_references(workspace, ref.path)
    pin_source_references(workspace, "unregistered.pdf")


def test_purge_artifact_kind_removes_only_that_kind(store, task_workspace):
    folder, workspace = task_workspace
    store.put_json(workspace, "paper.translation", "paper", {"translations": {"p1": "one"}})
    store.put_json(workspace, "paper.translation", "paper", {"translations": {"p1": "two"}})
    kept = store.put_text(
        workspace,
        "note.final",
        "note",
        "# Keep\n",
        media_type="text/markdown; charset=utf-8",
    )
    kept_path = Path(folder) / kept.content_ref["path"]
    kept_bytes = kept_path.read_bytes()
    kind_dir = Path(folder) / ".artifacts" / "structured" / "paper.translation"
    assert kind_dir.is_dir()

    try:
        purge_artifact_kind(workspace, "paper.translation")

        assert not kind_dir.exists()
        assert store.history(workspace, "paper.translation", "paper") == []
        assert store.head(workspace, "paper.translation", "paper") is None
        assert store.list_head_artifact_ids([workspace]) == {kept.id}
        assert [record.artifact_kind for record in store.list_op_records([workspace])] == ["note.final"]
        assert store.read_bytes(kept) == kept_bytes
        assert kept_path.read_bytes() == kept_bytes
        assert (Path(folder) / ".artifacts" / "structured" / "note.final").is_dir()
    finally:
        store.delete_workspaces([workspace])


def test_purge_artifact_kind_with_key_keeps_other_keys_of_the_kind(store, task_workspace):
    folder, workspace = task_workspace
    first = store.put_json(workspace, "note.outline", "first", {"title": "one"})
    store.put_json(workspace, "note.outline", "first", {"title": "two"})
    store.put_json(workspace, "note.outline", "second", {"title": "three"})
    kept = store.put_json(workspace, "note.outline", "second", {"title": "four"})
    structured = Path(folder) / ".artifacts" / "structured" / "note.outline"
    assert (Path(folder) / first.content_ref["path"]).is_file()
    assert (Path(folder) / kept.content_ref["path"]).is_file()

    try:
        purge_artifact_kind(workspace, "note.outline", "first")

        assert store.history(workspace, "note.outline", "first") == []
        assert store.head(workspace, "note.outline", "first") is None
        assert not (structured / "first").exists()
        assert [(item.version, item.status) for item in store.history(workspace, "note.outline", "second")] == [
            (1, "superseded"),
            (2, "accepted"),
        ]
        assert store.head(workspace, "note.outline", "second") == kept
        assert store.read_json(kept) == {"title": "four"}
        assert (Path(folder) / kept.content_ref["path"]).is_file()
        assert (structured / "second").is_dir()
        assert [(record.artifact_key, record.version_after) for record in store.list_op_records([workspace])] == [
            ("second", 1),
            ("second", 2),
        ]
    finally:
        store.delete_workspaces([workspace])


def test_purge_artifact_kind_retries_after_a_failed_object_delete(store, monkeypatch):
    from app.shared.path_helper import get_app_dir
    from app.shared.s3_service import S3Service

    owner = f"purge_{uuid.uuid4().hex[:8]}"
    folder = get_app_dir(f"users/{owner}/tasks/paper-task")
    workspace = workspace_for_path(folder)
    store.put_json(workspace, "paper.translation", "paper", {"translations": {"p1": "one"}})
    real_delete = S3Service.delete_file
    failed = {"done": False}

    def fail_once(self, key, *args, **kwargs):
        if not failed["done"] and "/.artifacts/structured/paper.translation/" in key:
            failed["done"] = True
            return False
        return real_delete(self, key, *args, **kwargs)

    try:
        with monkeypatch.context() as failure:
            failure.setattr(S3Service, "delete_file", fail_once)
            with pytest.raises(ArtifactStoreError):
                purge_artifact_kind(workspace, "paper.translation")
        assert failed["done"] is True
        assert store.head(workspace, "paper.translation", "paper") is not None
        assert store.history(workspace, "paper.translation", "paper")

        purge_artifact_kind(workspace, "paper.translation")

        assert store.history(workspace, "paper.translation", "paper") == []
        assert store.list_op_records([workspace]) == []
        assert not (Path(folder) / ".artifacts" / "structured" / "paper.translation").exists()
    finally:
        try:
            store.delete_workspaces([workspace])
        except Exception:
            pass
        shutil.rmtree(get_app_dir(f"users/{owner}"), ignore_errors=True)
        try:
            service = S3Service()
            for obj in service.list_files(prefix=f"users/{owner}/"):
                service.delete_file(obj["name"])
        except Exception:
            pass
        assert not os.path.exists(folder) or not any(Path(folder).iterdir())


def _png_bytes() -> bytes:
    import io

    from PIL import Image

    stream = io.BytesIO()
    Image.new("RGB", (10, 10), (255, 0, 0)).save(stream, format="PNG")
    return stream.getvalue()


def test_generated_basic_artifacts_record_acceptance_and_stay_head(store, task_workspace):
    _folder, workspace = task_workspace
    good = store.put_bytes(
        workspace, "slides.pages", "page_001", _png_bytes(), media_type="image/png"
    )
    assert good.status == "accepted"
    assert good.validation_report["acceptance"]["passed"] is True

    bad = store.put_bytes(
        workspace, "slides.pages", "page_001", b"not a png", media_type="image/png"
    )
    assert bad.status == "accepted"
    assert store.head(workspace, "slides.pages", "page_001").id == bad.id
    report = bad.validation_report["acceptance"]
    assert report["passed"] is False
    assert "invalid_image" in {issue["code"] for issue in report["issues"]}

    transcript = store.put_json(
        workspace, "recording.transcript", "transcript", {"format": "txt", "content": "   "}
    )
    assert store.head(workspace, "recording.transcript", "transcript").id == transcript.id
    assert transcript.validation_report["acceptance"]["passed"] is False
    assert "empty_artifact" in {
        issue["code"] for issue in transcript.validation_report["acceptance"]["issues"]
    }


def test_acceptance_exception_still_writes_the_artifact(store, task_workspace, monkeypatch):
    from app.kernel import validation

    _folder, workspace = task_workspace

    def broken(_candidate):
        raise RuntimeError("validator exploded")

    monkeypatch.setitem(validation._registry, "slides.pages", broken)
    artifact = store.put_bytes(
        workspace, "slides.pages", "page_001", _png_bytes(), media_type="image/png"
    )
    assert store.head(workspace, "slides.pages", "page_001").id == artifact.id
    report = artifact.validation_report["acceptance"]
    assert report["passed"] is None
    assert report["error"] == "RuntimeError"
    assert artifact.status == "accepted"


def test_legacy_registration_and_migration_do_not_record_acceptance(store, task_workspace):
    folder, workspace = task_workspace
    slides = Path(folder) / "slides_img"
    slides.mkdir()
    (slides / "page_001.png").write_bytes(b"png-1")
    (slides / "all_pages.json").write_text(
        json.dumps({"page_001": {"detailed_markdown": "page 1"}}), encoding="utf-8"
    )

    ensure_task_artifacts(folder)

    page = store.head(workspace, "slides.pages", "page_001")
    assert page is not None and page.validation_report is None
    legacy = store.head(workspace, "slides.page_analysis", "all_pages")
    assert legacy is not None and legacy.schema_version == 0 and legacy.validation_report is None
    migrated, payload = read_json_artifact(folder, "slides.page_analysis", "all_pages")
    assert migrated.schema_version == 1
    assert payload["page_001"]["detailed_markdown"] == "page 1"
    assert migrated.validation_report is None


def test_page_batch_opens_the_source_pdf_once(store, data_tmp_path):
    from unittest.mock import patch

    from app.document_parsing import source_facts
    from app.kernel.artifacts import BytesArtifact, ReferenceArtifact

    folder = data_tmp_path / "deck-task"
    folder.mkdir()
    workspace = workspace_for_path(str(folder))
    try:
        (folder / "lecture.pdf").write_bytes(make_pdf([Page(size=(130, 80))] * 30))
        store.put_references(
            workspace,
            [
                ReferenceArtifact(
                    kind="source.slides",
                    key="lecture.pdf",
                    path="lecture.pdf",
                    media_type="application/pdf",
                )
            ],
        )
        image = _png_bytes()
        with patch.object(source_facts, "open_pdf", wraps=source_facts.open_pdf) as opened:
            written = store.put_bytes_batch(
                workspace,
                [
                    BytesArtifact(
                        kind="slides.pages",
                        key=f"page_{index:03d}",
                        data=image,
                        media_type="image/png",
                    )
                    for index in range(1, 31)
                ],
            )
        assert len(written) == 30
        assert all(item.validation_report["acceptance"]["passed"] for item in written)
        opened.assert_called_once()
    finally:
        store.delete_workspaces([workspace])


def test_recording_audio_registration_records_probed_duration(store, task_workspace, monkeypatch):
    from app.document_parsing import source_facts
    from app.kernel.artifact_legacy import record_recording_audio

    folder, workspace = task_workspace
    audio = Path(folder) / "lecture.mp3"
    audio.write_bytes(b"audio-bytes")
    monkeypatch.setattr(source_facts, "probe_duration", lambda path: 12.5)
    artifact = record_recording_audio(folder, str(audio))
    assert artifact.content_ref["metadata"] == {"filename": "lecture.mp3", "duration_sec": 12.5}
    assert store.head(workspace, "recording.audio", "lecture.mp3").id == artifact.id


def test_recording_audio_registration_omits_unknown_duration(store, task_workspace, monkeypatch):
    from app.document_parsing import source_facts
    from app.kernel.artifact_legacy import record_recording_audio

    folder, _workspace = task_workspace
    audio = Path(folder) / "lecture.mp3"
    audio.write_bytes(b"audio-bytes")
    monkeypatch.setattr(source_facts, "probe_duration", lambda path: None)
    artifact = record_recording_audio(folder, str(audio))
    assert artifact.content_ref["metadata"] == {"filename": "lecture.mp3"}
