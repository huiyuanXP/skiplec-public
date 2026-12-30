"""OpRecord checkpoints, rewind and the unified retention policy on both persistence backends."""

from __future__ import annotations

import shutil
import uuid
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest
from sqlalchemy import text

from app.core.config import settings
from app.core.db import engine
from app.document_parsing.sidenote_handler import record_recording_page_analysis
from app.kernel.artifact_legacy import record_frame_files, record_frame_lists
from app.kernel.artifacts import (
    BytesArtifact,
    artifact_ref,
    get_artifact_store,
    previous_restorable_version,
    restore_artifact_head,
    workspace_for_task_folder,
)
from app.kernel.checkpoints import (
    CheckpointNotFound,
    CheckpointUnavailable,
    CheckpointUnsupported,
    rewind_checkpoint,
    undo_group,
)
from app.kernel.history_usage import StoredFiles
from app.kernel.retention import RetentionForbidden, run_retention
from app.kernel.rewind_registry import register_rewind_hook, rewind_lock_for
from app.persistence import artifacts as data_api_artifacts
from app.persistence import task_jobs as data_api_tasks
from app.shared.path_helper import get_app_dir
from tests.notes.data_api_scratch import scratch_database

pytestmark = pytest.mark.skipif(engine.dialect.name != "postgresql", reason="kernel tests run on PostgreSQL")


def _clean_sql():
    with engine.begin() as connection:
        connection.execute(text("TRUNCATE artifacts, artifact_heads, op_records CASCADE"))


@pytest.fixture(scope="module")
def data_api_database():
    with scratch_database("test_checkpoints_data_api", "artifacts, artifact_heads, op_records, workspace_migrations") as database:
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
    monkeypatch.setattr(data_api_tasks, "_database", lambda: database)
    yield get_artifact_store()


@pytest.fixture
def task_workspace(tmp_path):
    folder = tmp_path / "users" / "alice" / "tasks" / "task-1"
    folder.mkdir(parents=True)
    return str(folder), workspace_for_task_folder(str(folder))


@pytest.fixture
def owned_workspace(store):
    folder = get_app_dir(f"users/alice/tasks/task-{uuid.uuid4().hex[:10]}")
    Path(folder).mkdir(parents=True, exist_ok=True)
    workspace = workspace_for_task_folder(folder)
    yield folder, workspace
    shutil.rmtree(folder, ignore_errors=True)
    store.delete_workspaces([workspace])


def _utc_now_naive() -> datetime:
    return datetime.now(UTC).replace(tzinfo=None)


def test_every_write_records_an_op_record_with_writer_versions_and_group(store, task_workspace):
    _folder, workspace = task_workspace
    first = store.put_json(
        workspace, "note.outline", "outline", {"v": 1}, writer_type="user", writer_id="user-1"
    )
    second = store.put_json(
        workspace,
        "note.outline",
        "outline",
        {"v": 2},
        writer_type="run",
        writer_id="agent-1",
        run_id="run-9",
    )

    records = store.list_workspace_checkpoints(workspace)
    assert len(records) == 2
    assert (records[0].artifact_id, records[0].artifact_kind, records[0].artifact_key) == (
        first.id,
        "note.outline",
        "outline",
    )
    assert (records[0].version_before, records[0].version_after) == (None, 1)
    assert (records[0].writer_type, records[0].writer_id, records[0].run_id) == ("user", "user-1", None)
    assert records[0].group_id
    assert (records[1].version_before, records[1].version_after) == (1, 2)
    assert (records[1].writer_type, records[1].writer_id, records[1].run_id) == (
        "run",
        "agent-1",
        "run-9",
    )
    assert records[1].group_id != records[0].group_id
    assert records[1].artifact_id == second.id

    batch = store.put_json_batch(
        workspace,
        [("note.outline", "outline", {"v": 3}), ("note.source_index", "index", {"i": 3})],
        writer_type="plugin",
        writer_id="vibe-plugin",
        group_id="group-shared",
    )
    assert len(batch) == 2
    group_records = store.list_group_checkpoints(workspace, "group-shared")
    assert len(group_records) == 2
    assert {record.artifact_key for record in group_records} == {"outline", "index"}
    assert {record.group_id for record in group_records} == {"group-shared"}


def test_rewind_restores_any_checkpoint_and_repeats_idempotently(store, task_workspace):
    _folder, workspace = task_workspace
    payloads = {1: {"page_001": {"summary": "v1"}}, 2: {"page_001": {"summary": "v2"}}, 3: {"page_001": {"summary": "v3"}}}
    for version in (1, 2, 3):
        store.put_json(
            workspace, "slides.page_analysis", "all_pages", payloads[version], writer_type="user", writer_id="u"
        )
    checkpoints = store.list_workspace_checkpoints(workspace)
    cp1, cp2, cp3 = checkpoints[0], checkpoints[1], checkpoints[2]

    result = rewind_checkpoint(cp1.id)
    head = store.head(workspace, "slides.page_analysis", "all_pages")
    assert head.version == 4
    assert store.read_json(head) == payloads[1]
    assert [(c.kind, c.key, c.target_version, c.new_version) for c in result.conflicts] == [
        ("slides.page_analysis", "all_pages", 1, 4)
    ]
    assert result.conflicts[0].previous_head_version == 3
    assert result.rewind_group_id != cp1.group_id

    repeated = rewind_checkpoint(cp1.id)
    assert repeated.conflicts == []
    assert store.head(workspace, "slides.page_analysis", "all_pages").version == 4
    assert [item.version for item in store.history(workspace, "slides.page_analysis", "all_pages")] == [1, 2, 3, 4]
    assert len(store.list_workspace_checkpoints(workspace)) == 4

    to_second = rewind_checkpoint(cp2.id)
    assert store.head(workspace, "slides.page_analysis", "all_pages").version == 5
    assert store.read_json(store.head(workspace, "slides.page_analysis", "all_pages")) == payloads[2]
    assert [(c.target_version, c.new_version) for c in to_second.conflicts] == [(2, 5)]

    rewind_checkpoint(cp3.id)
    assert store.read_json(store.head(workspace, "slides.page_analysis", "all_pages")) == payloads[3]
    assert store.head(workspace, "slides.page_analysis", "all_pages").version == 6


def test_group_checkpoint_rewinds_every_artifact_and_reports_only_changed_ones(store, task_workspace):
    _folder, workspace = task_workspace
    first_payload = {"page_001": {"summary": "v1"}}
    second_payload = {"page_002": {"summary": "v1"}}
    store.put_json_batch(
        workspace,
        [("slides.page_analysis", "all_pages", first_payload), ("slides.page_analysis", "pages2", second_payload)],
        writer_type="run",
        writer_id="agent",
        run_id="run-1",
        group_id="group-1",
    )
    first_record = store.list_workspace_checkpoints(workspace)[0]
    store.put_json(
        workspace, "slides.page_analysis", "all_pages", {"page_001": {"summary": "v2"}}, writer_type="user", writer_id="u"
    )

    result = rewind_checkpoint(first_record.id)

    first = store.head(workspace, "slides.page_analysis", "all_pages")
    second = store.head(workspace, "slides.page_analysis", "pages2")
    assert (first.version, store.read_json(first)) == (3, first_payload)
    assert (second.version, store.read_json(second)) == (1, second_payload)
    assert {(change.kind, change.key) for change in result.changes} == {
        ("slides.page_analysis", "all_pages"),
        ("slides.page_analysis", "pages2"),
    }
    assert [(c.kind, c.key, c.target_version, c.new_version) for c in result.conflicts] == [
        ("slides.page_analysis", "all_pages", 1, 3)
    ]


def test_unknown_or_foreign_checkpoint_is_rejected(store, task_workspace):
    _folder, workspace = task_workspace
    store.put_json(workspace, "slides.page_analysis", "all_pages", {"page_001": {"summary": "v1"}}, writer_type="user", writer_id="u")
    checkpoint = store.list_workspace_checkpoints(workspace)[0]

    with pytest.raises(CheckpointNotFound):
        rewind_checkpoint("missing-checkpoint")
    with pytest.raises(CheckpointNotFound):
        rewind_checkpoint(checkpoint.id, workspace="users/bob/tasks/other")


def test_rewind_reports_a_cleaned_target_version_as_unavailable(store, task_workspace):
    _folder, workspace = task_workspace
    first = store.put_json(workspace, "slides.page_analysis", "all_pages", {"page_001": {"summary": "v1"}}, writer_type="user", writer_id="u")
    store.put_json(workspace, "slides.page_analysis", "all_pages", {"page_001": {"summary": "v2"}}, writer_type="user", writer_id="u")
    checkpoint = store.list_workspace_checkpoints(workspace)[0]
    store.delete_artifacts(workspace, [first.id])

    with pytest.raises(CheckpointUnavailable):
        rewind_checkpoint(checkpoint.id)


def _set_replaced_at(artifact_id: str, when: datetime) -> None:
    """Move the moment a superseded version stopped being the head, on either backend."""
    statement = "UPDATE artifacts SET updated_at = :when WHERE id = :id"
    parameters = {"when": when, "id": artifact_id}
    if settings.PERSISTENCE_BACKEND == "data_api":
        with data_api_artifacts._database().transaction() as transaction:
            transaction.execute(statement, parameters)
    else:
        with engine.begin() as connection:
            connection.execute(text(statement), parameters)


def _record_artifact_ids(store, workspace: str) -> set[str]:
    return {record.artifact_id for record in store.list_op_records([workspace])}


def test_seven_day_retention_cleans_versions_and_op_records_and_marks_lineage(store, owned_workspace):
    folder, workspace = owned_workspace
    base_one = store.put_json(workspace, "note.outline", "outline", {"v": 1}, writer_type="user", writer_id="u")
    base_two = store.put_json(workspace, "note.outline", "outline", {"v": 2}, writer_type="user", writer_id="u")
    store.put_json(
        workspace,
        "note.chapter",
        "chapter-1",
        {"base": 1},
        input_lineage={"inputs": [artifact_ref(base_one)]},
        writer_type="user",
        writer_id="u",
    )
    first_checkpoint = store.list_workspace_checkpoints(workspace)[0]

    outcome = run_retention(
        username="alice",
        workspace=workspace,
        now=_utc_now_naive() + timedelta(days=8),
    )

    assert outcome.pruned_versions == 1
    assert outcome.pruned_op_records == 1
    assert outcome.freed_bytes > 0
    history_rows = store.history(workspace, "note.outline", "outline")
    assert [row.version for row in history_rows] == [2]
    chapter = store.head(workspace, "note.chapter", "chapter-1")
    assert chapter is not None
    assert chapter.input_lineage["inputs"][0]["cleaned"] is True
    assert chapter.input_lineage["inputs"][0]["artifact_id"] == base_one.id
    assert _record_artifact_ids(store, workspace) == {base_two.id, chapter.id}
    assert not list((Path(folder) / ".artifacts").rglob(f"*{base_one.content_ref['sha256'][:12]}*"))
    with pytest.raises(CheckpointNotFound):
        rewind_checkpoint(first_checkpoint.id)


def test_retention_keeps_latest_good_analysis_across_failed_retries(store, owned_workspace):
    _folder, workspace = owned_workspace
    page = (workspace, "slides.page_analysis", "all_pages")
    now = _utc_now_naive()
    store.put_json(*page, {"page_001": "First"}, created_at=now - timedelta(days=8))
    good = store.put_json(*page, {"page_001": "Revised"}, created_at=now - timedelta(days=9))
    failed = store.put_json(*page, {"page_001": ""}, created_at=now - timedelta(days=8))
    retry = store.put_json(*page, {"page_001": " "})
    for replaced in store.history(*page)[:-1]:
        _set_replaced_at(replaced.id, now - timedelta(days=8))
    assert good.validation_report["acceptance"]["passed"] is True
    assert failed.validation_report["acceptance"]["passed"] is False
    assert retry.validation_report["acceptance"]["passed"] is False

    run_retention(username="alice", workspace=workspace, now=now)

    assert [row.id for row in store.history(*page)] == [good.id, retry.id]
    assert _record_artifact_ids(store, workspace) == {good.id, retry.id}
    assert store.read_json(good)["page_001"]["detailed_markdown"] == "Revised"

    passed = store.put_json(*page, {"page_001": "Corrected"})
    assert passed.validation_report["acceptance"]["passed"] is True
    run_retention(username="alice", workspace=workspace, now=now)
    assert [row.id for row in store.history(*page)] == [retry.id, passed.id]


def test_quota_excludes_blob_shared_with_restorable_version(store, owned_workspace):
    _folder, workspace = owned_workspace
    page = (workspace, "slides.pages", "page_001")
    other_page = (workspace, "slides.pages", "page_002")
    good = store.put_bytes(*page, b"shared", producer="legacy")
    shared = store.put_bytes(*other_page, b"shared", producer="legacy")
    other_head = store.put_bytes(*other_page, b"replacement", producer="legacy")
    failed = store.put_bytes(*page, b"broken", validation_report={"acceptance": {"passed": False}})

    result = run_retention(username="alice", workspace=workspace, quota_bytes=0)

    assert (result.remaining_bytes, result.pruned_versions) == (0, 0)
    assert {row.id for row in store.list_artifacts([workspace])} == {good.id, failed.id, shared.id, other_head.id}
    assert store.read_bytes(good) == b"shared"


def test_note_replaced_today_keeps_the_old_version_seven_days_from_replacement(store, owned_workspace):
    _folder, workspace = owned_workspace
    now = _utc_now_naive()
    old = store.put_text(workspace, "note.final", "note", "# old", created_at=now - timedelta(days=8))
    new = store.put_text(workspace, "note.final", "note", "# new", group_id="today-edit")

    run_retention(username="alice", workspace=workspace)

    assert [item.id for item in store.history(workspace, "note.final", "note")] == [old.id, new.id]
    assert _record_artifact_ids(store, workspace) == {old.id, new.id}
    undo_group("today-edit", workspace=workspace)
    restored = store.head(workspace, "note.final", "note")
    assert store.read_text(restored) == "# old"

    run_retention(username="alice", workspace=workspace, now=now + timedelta(days=6))
    assert {old.id, new.id} <= {item.id for item in store.history(workspace, "note.final", "note")}
    assert {old.id, new.id} <= _record_artifact_ids(store, workspace)

    outcome = run_retention(username="alice", workspace=workspace, now=_utc_now_naive() + timedelta(days=7, seconds=1))
    assert (outcome.pruned_versions, outcome.pruned_op_records) == (2, 2)
    assert [item.id for item in store.history(workspace, "note.final", "note")] == [restored.id]
    assert _record_artifact_ids(store, workspace) == {restored.id}
    assert store.read_text(store.head(workspace, "note.final", "note")) == "# old"


def test_each_version_ages_from_the_last_time_it_was_replaced(store, owned_workspace):
    _folder, workspace = owned_workspace
    kind, key = "slides.page_analysis", "all_pages"
    now = _utc_now_naive()
    created = now - timedelta(days=30)
    v1 = store.put_json(workspace, kind, key, {"page_001": {"summary": "v1"}}, created_at=created)
    checkpoint = store.list_workspace_checkpoints(workspace)[0]
    v2 = store.put_json(workspace, kind, key, {"page_001": {"summary": "v2"}}, created_at=created)
    rewind_checkpoint(checkpoint.id)
    v3 = store.head(workspace, kind, key)
    v4 = store.put_json(workspace, kind, key, {"page_001": {"summary": "v4"}})
    assert v3.content_ref["path"] == v1.content_ref["path"]
    _set_replaced_at(v1.id, now - timedelta(days=8))
    _set_replaced_at(v2.id, now - timedelta(days=5))
    _set_replaced_at(v3.id, now - timedelta(days=1))

    def surviving() -> list[str]:
        return [item.id for item in store.history(workspace, kind, key)]

    run_retention(username="alice", workspace=workspace, now=now)
    assert surviving() == [v2.id, v3.id, v4.id]
    assert store.read_json(store.get(workspace, kind, key, v3.version)) == {"page_001": {"summary": "v1"}}

    run_retention(username="alice", workspace=workspace, now=now + timedelta(days=3))
    assert surviving() == [v3.id, v4.id]

    run_retention(username="alice", workspace=workspace, now=now + timedelta(days=7))
    assert surviving() == [v4.id]
    assert _record_artifact_ids(store, workspace) == {v4.id}


def test_retired_head_is_kept_seven_days_from_retirement(store, owned_workspace):
    _folder, workspace = owned_workspace
    now = _utc_now_naive()
    artifact = store.put_text(workspace, "note.chapter", "a", "retired", created_at=now - timedelta(days=8))
    store.supersede_head(workspace, "note.chapter", "a")

    run_retention(username="alice", workspace=workspace)
    run_retention(username="alice", workspace=workspace, now=now + timedelta(days=6))
    assert [item.id for item in store.history(workspace, "note.chapter", "a")] == [artifact.id]
    assert _record_artifact_ids(store, workspace) == {artifact.id}

    run_retention(username="alice", workspace=workspace, now=_utc_now_naive() + timedelta(days=7, seconds=1))
    assert store.history(workspace, "note.chapter", "a") == []
    assert store.list_op_records([workspace]) == []


def test_versions_that_were_never_head_age_from_creation(store, owned_workspace):
    _folder, workspace = owned_workspace
    head = store.put_text(workspace, "note.chapter", "a", "head")
    store.put_text(
        workspace, "note.chapter", "a", "draft", status="staged",
        created_at=_utc_now_naive() - timedelta(days=8),
    )

    outcome = run_retention(username="alice", workspace=workspace)

    assert (outcome.pruned_versions, outcome.pruned_op_records) == (1, 1)
    assert [item.id for item in store.history(workspace, "note.chapter", "a")] == [head.id]
    assert _record_artifact_ids(store, workspace) == {head.id}


def test_quota_cleans_the_version_replaced_longest_ago_first(store, owned_workspace):
    _folder, workspace = owned_workspace
    now = _utc_now_naive()
    early = store.put_text(workspace, "note.chapter", "a", "A" * 800, created_at=now - timedelta(days=3))
    late = store.put_text(workspace, "note.chapter", "b", "B" * 800, created_at=now - timedelta(days=2))
    head_a = store.put_text(workspace, "note.chapter", "a", "C" * 800)
    head_b = store.put_text(workspace, "note.chapter", "b", "D" * 800)
    _set_replaced_at(early.id, now - timedelta(hours=1))
    _set_replaced_at(late.id, now - timedelta(days=1))
    usage = early.content_ref["size"] + late.content_ref["size"]

    outcome = run_retention(username="alice", workspace=workspace, quota_bytes=usage - 1)

    assert (outcome.pruned_versions, outcome.pruned_op_records) == (1, 1)
    assert {row.id for row in store.list_artifacts([workspace])} == {early.id, head_a.id, head_b.id}
    assert _record_artifact_ids(store, workspace) == {early.id, head_a.id, head_b.id}

    outcome = run_retention(username="alice", workspace=workspace, quota_bytes=1)

    assert (outcome.pruned_versions, outcome.pruned_op_records) == (1, 1)
    assert {row.id for row in store.list_artifacts([workspace])} == {head_a.id, head_b.id}
    assert _record_artifact_ids(store, workspace) == {head_a.id, head_b.id}


def test_save_during_cleanup_keeps_the_version_it_just_replaced(store, owned_workspace, monkeypatch):
    _folder, workspace = owned_workspace
    old = store.put_text(workspace, "note.final", "note", "v1", created_at=_utc_now_naive() - timedelta(days=8))
    store_class = type(store)
    list_heads = store_class.list_head_artifact_ids
    saved = []

    def save_then_list(self, workspaces):
        if not saved:
            saved.append(self.put_text(workspace, "note.final", "note", "v2"))
        return list_heads(self, workspaces)

    monkeypatch.setattr(store_class, "list_head_artifact_ids", save_then_list)

    run_retention(username="alice", workspace=workspace)

    assert [item.id for item in store.history(workspace, "note.final", "note")] == [old.id, saved[0].id]
    assert _record_artifact_ids(store, workspace) == {old.id, saved[0].id}


def test_workspace_migration_marker_runs_once_and_is_removed_with_workspace(store, owned_workspace):
    _folder, workspace = owned_workspace
    assert store.is_workspace_migrated(workspace, "sample_migration") is False
    store.mark_workspace_migrated(workspace, "sample_migration")
    assert store.is_workspace_migrated(workspace, "sample_migration") is True
    store.mark_workspace_migrated(workspace, "sample_migration")
    store.delete_workspaces([workspace])
    assert store.is_workspace_migrated(workspace, "sample_migration") is False


def test_retention_refuses_another_users_workspace(store, owned_workspace, task_workspace):
    _folder, workspace = owned_workspace
    store.put_text(workspace, "note.chapter", "a", "A" * 100, writer_type="user", writer_id="u")

    with pytest.raises(RetentionForbidden):
        run_retention(username="bob", workspace=workspace, quota_bytes=1)
    assert store.head(workspace, "note.chapter", "a") is not None

    _other_folder, other_workspace = task_workspace
    with pytest.raises(RetentionForbidden):
        run_retention(username="alice", workspace=other_workspace, quota_bytes=1)


def test_unselected_recording_frames_are_non_heads_and_age_out_while_selected_stay(store, owned_workspace):
    folder, workspace = owned_workspace
    frames_dir = Path(folder) / "frames"
    frames_dir.mkdir(parents=True)
    (frames_dir / "frame_01.jpg").write_bytes(b"selected-frame")
    (frames_dir / "frame_02.jpg").write_bytes(b"duplicate-frame")

    record_frame_files(
        folder,
        [str(frames_dir / "frame_01.jpg"), str(frames_dir / "frame_02.jpg")],
        selected_names=["frame_01.jpg"],
        producer="recipe:recording",
    )
    store = get_artifact_store()
    assert store.head(workspace, "recording.frame", "frame_01.jpg") is not None
    assert store.head(workspace, "recording.frame", "frame_02.jpg") is None
    unselected = store.history(workspace, "recording.frame", "frame_02.jpg")
    assert len(unselected) == 1 and unselected[0].status == "superseded"

    outcome = run_retention(
        username="alice",
        workspace=workspace,
        now=_utc_now_naive() + timedelta(days=8),
    )

    assert outcome.pruned_versions >= 1
    assert store.history(workspace, "recording.frame", "frame_02.jpg") == []
    assert store.head(workspace, "recording.frame", "frame_01.jpg") is not None
    assert (frames_dir / "frame_01.jpg").exists()
    assert not (frames_dir / "frame_02.jpg").exists()


@pytest.mark.parametrize("action", ["undo", "rewind"])
def test_checkpoint_restores_last_published_body(store, task_workspace, action):
    _, workspace = task_workspace
    key = (workspace, "note.final", "note")
    store.put_text(*key, "published")
    for status in ("staged", "rejected", "rejected"):
        store.put_text(*key, "candidate", status=status)
    checkpoint = store.list_workspace_checkpoints(workspace)[-1]
    store.put_text(*key, "latest", group_id="latest")

    if action == "undo":
        result = undo_group("latest", workspace=workspace)
    else:
        result = rewind_checkpoint(checkpoint.id, workspace=workspace)

    assert [change.target_version for change in result.changes] == [1]
    assert store.read_text(store.head(*key)) == "published"


def test_undo_group_restores_version_before_and_reports_conflicts(store, owned_workspace):
    _folder, workspace = owned_workspace
    p1 = {"page_001": {"summary": "v1"}}
    p2 = {"page_001": {"summary": "v2"}}
    p3 = {"page_001": {"summary": "v3"}}
    store.put_json(workspace, "slides.page_analysis", "a", p1, writer_type="user", writer_id="alice")
    store.put_json(workspace, "slides.page_analysis", "b", p1, writer_type="user", writer_id="alice")
    store.put_json_batch(
        workspace,
        [("slides.page_analysis", "a", p2), ("slides.page_analysis", "b", p2)],
        writer_type="user",
        writer_id="alice",
        group_id="group-undo-1",
    )
    store.put_json(workspace, "slides.page_analysis", "a", p3, writer_type="user", writer_id="alice")

    result = undo_group("group-undo-1", workspace=workspace)

    assert result.group_id == "group-undo-1"
    assert {change.key: change.target_version for change in result.changes} == {"a": 1, "b": 1}
    assert {conflict.key for conflict in result.conflicts} == {"a", "b"}
    assert store.read_json(store.head(workspace, "slides.page_analysis", "a")) == p1
    assert store.read_json(store.head(workspace, "slides.page_analysis", "b")) == p1

    repeated = undo_group("group-undo-1", workspace=workspace)
    assert repeated.conflicts == []
    assert store.read_json(store.head(workspace, "slides.page_analysis", "a")) == p1
    assert store.read_json(store.head(workspace, "slides.page_analysis", "b")) == p1


def test_history_page_supports_limit_offset_and_head_exclusion(store, owned_workspace):
    _folder, workspace = owned_workspace
    for index in range(1, 5):
        store.put_text(workspace, "note.outline", "outline", f"v{index}", writer_type="user", writer_id="u")
    head = store.head(workspace, "note.outline", "outline")
    page = store.history_page(workspace, "note.outline", "outline", limit=2, offset=0, exclude_id=head.id)
    assert [item.version for item in page] == [3, 2]
    next_page = store.history_page(workspace, "note.outline", "outline", limit=2, offset=2, exclude_id=head.id)
    assert [item.version for item in next_page] == [1]


def test_amend_text_updates_one_version_in_place_without_new_op_record(store, owned_workspace):
    _folder, workspace = owned_workspace
    first = store.put_text(workspace, "note.final", "note", "v1", producer="user:edit", writer_type="user", writer_id="u")
    old_content_path = str(Path(_folder) / first.content_ref["path"])
    amended = store.amend_text(
        workspace,
        first,
        "v2",
        media_type="text/markdown; charset=utf-8",
        validation_report={"file_name": "note.md"},
    )

    assert amended.id == first.id and amended.version == 1
    assert store.read_text(store.head(workspace, "note.final", "note")) == "v2"
    assert [item.version for item in store.history(workspace, "note.final", "note")] == [1]
    assert len(store.list_workspace_checkpoints(workspace)) == 1
    assert not Path(old_content_path).exists()


def test_hook_failure_is_repaired_by_repeating_rewind(store, owned_workspace):
    from app.notes import note_rewind
    from app.notes.note_rewind import register_builtin_rewind_hooks

    folder, workspace = owned_workspace
    store.put_json(workspace, "slides.page_analysis", "all_pages", {"page_001": {"summary": "v1"}}, writer_type="user", writer_id="u")
    store.put_json(workspace, "slides.page_analysis", "all_pages", {"page_001": {"summary": "v2"}}, writer_type="user", writer_id="u")
    first = next(
        record
        for record in store.list_workspace_checkpoints(workspace)
        if record.artifact_kind == "slides.page_analysis" and record.version_after == 1
    )
    original = note_rewind.apply_slides_page_analysis_rewind
    lock_factory = rewind_lock_for("slides.page_analysis")
    attempts = {"count": 0}

    def flaky(ws, artifact):
        attempts["count"] += 1
        if attempts["count"] == 1:
            raise RuntimeError("projection failed")
        return original(ws, artifact)

    register_rewind_hook("slides.page_analysis", flaky, lock_factory=lock_factory)
    try:
        with pytest.raises(RuntimeError, match="projection failed"):
            rewind_checkpoint(first.id)
        assert store.read_json(store.head(workspace, "slides.page_analysis", "all_pages")) == {"page_001": {"summary": "v1"}}
        assert not (Path(folder) / "slides_img" / "all_pages.json").exists()

        repaired = rewind_checkpoint(first.id)
        assert repaired.conflicts == []
        assert attempts["count"] == 2
        assert (Path(folder) / "slides_img" / "all_pages.json").exists()
        assert store.read_json(store.head(workspace, "slides.page_analysis", "all_pages")) == {"page_001": {"summary": "v1"}}
    finally:
        register_builtin_rewind_hooks()


def test_unsupported_kind_rewind_and_undo_are_rejected_without_writes(store, owned_workspace):
    _folder, workspace = owned_workspace
    store.put_json(workspace, "note.outline", "outline", {"v": 1}, writer_type="user", writer_id="u")
    checkpoint = store.list_workspace_checkpoints(workspace)[0]
    with pytest.raises(CheckpointUnsupported):
        rewind_checkpoint(checkpoint.id)
    assert store.read_json(store.head(workspace, "note.outline", "outline")) == {"v": 1}
    store.put_json(workspace, "note.outline", "outline", {"v": 2}, writer_type="user", writer_id="u", group_id="unsupported-group")
    with pytest.raises(CheckpointUnsupported):
        undo_group("unsupported-group", workspace=workspace)
    assert store.read_json(store.head(workspace, "note.outline", "outline")) == {"v": 2}


def test_paper_layout_and_translation_rewinds_update_their_files(store, owned_workspace):
    import json

    folder, workspace = owned_workspace
    layout_v1 = {"pages": [{"pageIndex": 0, "width": 10.0, "height": 20.0, "blocks": []}]}
    layout_v2 = {"pages": [{"pageIndex": 0, "width": 30.0, "height": 40.0, "blocks": []}]}
    layout_group = "layout-write"
    store.put_json(workspace, "paper.layout", "layout.json", layout_v1, writer_type="user", writer_id="u")
    store.put_json(workspace, "paper.layout", "layout.json", layout_v2, writer_type="user", writer_id="u", group_id=layout_group)
    first_layout_checkpoint = next(
        record
        for record in store.list_workspace_checkpoints(workspace)
        if record.artifact_kind == "paper.layout" and record.version_after == 1
    )
    rewind_checkpoint(first_layout_checkpoint.id)
    assert json.loads((Path(folder) / "layout.json").read_text(encoding="utf-8")) == layout_v1

    translation_v1 = {"blocks": {"b1": {"translated_text": "one"}}}
    translation_v2 = {"blocks": {"b1": {"translated_text": "two"}}}
    expected_translation_v1 = {
        **translation_v1,
        "version": 1,
        "file_name": "",
        "target_language": "zh-CN",
    }
    store.put_json(workspace, "paper.translation", "translations", translation_v1, writer_type="user", writer_id="u")
    translation_first = [record for record in store.list_workspace_checkpoints(workspace) if record.artifact_kind == "paper.translation"][0]
    store.put_json(workspace, "paper.translation", "translations", translation_v2, writer_type="user", writer_id="u", group_id="translation-write")

    def assert_translation_projection():
        head = store.head(workspace, "paper.translation", "translations")
        document = json.loads((Path(folder) / "paper_reader_translations.json").read_text(encoding="utf-8"))
        assert document == {**expected_translation_v1, "input_lineage": head.input_lineage}

    undo_group("translation-write", workspace=workspace)
    assert_translation_projection()
    rewind_checkpoint(translation_first.id)
    assert_translation_projection()


def test_undo_group_created_artifact_requires_an_earlier_version(store, owned_workspace):
    _folder, workspace = owned_workspace
    store.put_text(
        workspace,
        "note.final",
        "note",
        "# v1",
        producer="user:generate",
        group_id="created-note-group",
    )
    with pytest.raises(CheckpointUnavailable, match="created note.final/note and has no earlier version"):
        undo_group("created-note-group", workspace=workspace)
    head = store.head(workspace, "note.final", "note")
    assert head is not None and store.read_text(head) == "# v1"


def test_page_analysis_rewind_and_undo_keep_unselected_frame_files(store, owned_workspace):
    import json

    folder, workspace = owned_workspace
    frames = Path(folder) / "frames"
    frames.mkdir(parents=True)
    selected = frames / "frame_01.jpg"
    unselected = frames / "frame_02.jpg"
    selected.write_bytes(b"selected-frame")
    unselected.write_bytes(b"unselected-frame")
    record_frame_lists(
        str(folder),
        ["frame_01.jpg", "frame_02.jpg"],
        ["frame_01.jpg"],
        producer="recipe:recording",
    )
    record_frame_files(
        str(folder),
        [str(selected), str(unselected)],
        selected_names=["frame_01.jpg"],
        producer="recipe:recording",
    )
    v1 = {"frame_01": {"summary": "v1"}}
    v2 = {"frame_01": {"summary": "v2"}}
    old_artifact = record_recording_page_analysis(str(folder), v1)
    checkpoint = next(
        record
        for record in store.list_workspace_checkpoints(workspace)
        if record.artifact_kind == "recording.page_analysis" and record.version_after == old_artifact.version
    )
    record_recording_page_analysis(str(folder), v2)

    rewind = rewind_checkpoint(checkpoint.id, workspace=workspace)

    assert selected.exists() and unselected.exists()
    assert json.loads((frames / "all_pages.json").read_text(encoding="utf-8")) == v1
    undo_group(rewind.rewind_group_id, workspace=workspace)
    assert selected.exists() and unselected.exists()
    assert json.loads((frames / "all_pages.json").read_text(encoding="utf-8")) == v2


def test_trash_quota_credit_stops_after_real_freed_bytes(store, owned_workspace, monkeypatch):
    import os

    from app.notes import trash
    from app.notes.trash_store import TrashedItem

    folder, workspace = owned_workspace
    store.put_text(workspace, "note.chapter", "old", "A" * 1200, writer_type="user", writer_id="u")
    store.put_text(workspace, "note.chapter", "old", "B" * 100, writer_type="user", writer_id="u")
    store.put_text(workspace, "note.chapter", "keep", "C" * 100, writer_type="user", writer_id="u")
    task_id = os.path.basename(folder.rstrip(os.sep))
    translation_path = Path(folder) / "paper_reader_translations.json"
    translation_path.write_text("T" * 2000, encoding="utf-8")

    class FakeStore:
        def list_items(self, clerk_user_id):
            return [
                TrashedItem("translation", task_id, "old translation", 1000),
                TrashedItem("translation", "newer-translation", "newer translation", 10),
            ]

    purged: list[tuple[str, str]] = []

    def purge(clerk_user_id, username, kind, item_id):
        purged.append((kind, item_id))
        if item_id == task_id:
            translation_path.unlink()
        return True

    class Outcome:
        purged = 0
        failed = 0

    monkeypatch.setattr("app.notes.trash_store.get_trash_store", lambda: FakeStore())

    def files(stored: StoredFiles, clerk: str, owner: str, kind: str, item_id: str) -> dict[str, int]:
        return stored.file(str(translation_path)) if item_id == task_id else {}

    monkeypatch.setattr(trash, "item_files", files)
    monkeypatch.setattr(trash, "purge_expired", lambda *_args, **_kwargs: Outcome())
    monkeypatch.setattr(trash, "purge_one", purge)
    monkeypatch.setattr("app.shared.storage_utils.use_object_storage", lambda: False)
    outcome = run_retention(
        username="alice",
        clerk_user_id="clerk-alice",
        workspace=workspace,
        quota_bytes=1200,
    )

    assert purged == [("translation", task_id)]
    assert (outcome.remaining_bytes, outcome.freed_bytes) == (1200, 2000)
    assert store.head(workspace, "note.chapter", "keep") is not None
    assert store.head(workspace, "note.chapter", "old") is not None


def test_amend_rejects_superseded_head_and_foreign_writer(store, owned_workspace):
    from app.kernel.artifacts import ArtifactStoreError

    _folder, workspace = owned_workspace
    first = store.put_text(
        workspace, "note.final", "note", "v1", producer="user:edit", writer_type="user", writer_id="alice"
    )
    second = store.put_text(
        workspace, "note.final", "note", "v2", producer="user:edit", writer_type="user", writer_id="alice"
    )
    with pytest.raises(ArtifactStoreError):
        store.amend_text(
            workspace,
            first,
            "stale",
            media_type="text/plain; charset=utf-8",
            validation_report=None,
            expected_writer_id="alice",
        )
    assert store.read_text(store.head(workspace, "note.final", "note")) == "v2"
    assert second.version == 2

    foreign = store.put_text(
        workspace, "note.final", "other", "bob-text", producer="user:edit", writer_type="user", writer_id="bob"
    )
    with pytest.raises(ArtifactStoreError):
        store.amend_text(
            workspace,
            foreign,
            "alice-text",
            media_type="text/plain; charset=utf-8",
            validation_report=None,
            expected_writer_id="alice",
        )
    assert store.read_text(store.head(workspace, "note.final", "other")) == "bob-text"


@pytest.mark.parametrize(
    "kind",
    ["paper.translation", "paper.layout", "slides.page_analysis", "recording.page_analysis"],
)
def test_rewind_waits_for_the_shared_writer_lock(store, owned_workspace, kind):
    import os
    import threading
    import time
    from contextlib import contextmanager

    from app.kernel.projection_locks import folder_projection_lock
    from app.paper_reader.translation_service import locked_translation

    folder, workspace = owned_workspace
    task_id = os.path.basename(folder.rstrip(os.sep))
    payloads = {
        "paper.translation": (
            {"blocks": {"b1": {"translated_text": "v1"}}},
            {"blocks": {"b1": {"translated_text": "v2"}}},
        ),
        "paper.layout": (
            {"pages": [{"pageIndex": 0, "width": 10.0, "height": 10.0, "blocks": []}]},
            {"pages": [{"pageIndex": 0, "width": 20.0, "height": 20.0, "blocks": []}]},
        ),
        "slides.page_analysis": (
            {"page_001": {"summary": "v1"}},
            {"page_001": {"summary": "v2"}},
        ),
        "recording.page_analysis": (
            {"page_001": {"summary": "v1"}},
            {"page_001": {"summary": "v2"}},
        ),
    }[kind]
    keys = {"paper.layout": "layout.json", "paper.translation": "translations"}.get(kind, "all_pages")
    store.put_json(workspace, kind, keys, payloads[0], writer_type="user", writer_id="alice")
    checkpoint = next(
        record
        for record in store.list_workspace_checkpoints(workspace)
        if record.artifact_kind == kind and record.version_after == 1
    )
    store.put_json(
        workspace, kind, keys, payloads[1], writer_type="user", writer_id="alice", group_id=f"{kind}-second"
    )

    @contextmanager
    def writer_lock():
        if kind == "paper.translation":
            with locked_translation("alice", task_id):
                yield
        else:
            with folder_projection_lock(kind, folder):
                yield

    acquired = threading.Event()
    release = threading.Event()
    rewind_done = threading.Event()
    errors: list[BaseException] = []

    def hold_writer_lock():
        with writer_lock():
            acquired.set()
            release.wait(timeout=5)

    def run_rewind():
        try:
            rewind_checkpoint(checkpoint.id, workspace=workspace)
        except BaseException as exc:
            errors.append(exc)
        finally:
            rewind_done.set()

    writer = threading.Thread(target=hold_writer_lock)
    writer.start()
    assert acquired.wait(timeout=3)
    rewind = threading.Thread(target=run_rewind)
    rewind.start()
    time.sleep(0.2)
    assert not rewind_done.is_set(), "rewind must wait for the writer's projection lock"
    release.set()
    writer.join(timeout=5)
    rewind.join(timeout=5)
    assert errors == []
    assert rewind_done.is_set()
    head = store.head(workspace, kind, keys)
    assert store.read_json(head) == (
        {"blocks": {"b1": {"translated_text": "v1"}}, "version": 1, "file_name": "", "target_language": "zh-CN"}
        if kind == "paper.translation"
        else payloads[0]
    )


def test_rewind_waits_for_create_paper_reader_document_writer(store, owned_workspace, monkeypatch):
    import json
    import shutil
    import threading

    from app.kernel.artifact_legacy import record_paper_layout
    from app.paper_reader import storage_service

    _folder, _workspace = owned_workspace
    username = "alice"
    pdf_data = b"%PDF-1.4 layout"
    payload_v1 = {
        "pdf_info": [
            {
                "page_idx": 0,
                "page_size": [612, 792],
                "para_blocks": [
                    {"index": 1, "type": "text", "bbox": [72, 96, 320, 128], "content": "v1"}
                ],
            }
        ]
    }
    payload_v2 = {
        "pdf_info": [
            {
                "page_idx": 0,
                "page_size": [600, 800],
                "para_blocks": [
                    {"index": 1, "type": "text", "bbox": [72, 96, 320, 128], "content": "v2"}
                ],
            }
        ]
    }
    json_data = json.dumps(payload_v1).encode("utf-8")
    document_id = storage_service.build_document_id("layout-paper", "layout.pdf", "layout.json", pdf_data, json_data)
    root_dir = storage_service.get_paper_reader_root_dir(username)
    document_dir = Path(root_dir) / document_id
    document_dir.mkdir(parents=True, exist_ok=True)
    workspace = workspace_for_task_folder(str(document_dir))
    try:
        record_paper_layout(str(document_dir), "layout.json", payload_v1, producer="user")
        checkpoint = next(
            record
            for record in store.list_workspace_checkpoints(workspace)
            if record.artifact_kind == "paper.layout" and record.version_after == 1
        )
        record_paper_layout(str(document_dir), "layout.json", payload_v2, producer="user")
        expected = store.read_json(store.get(workspace, "paper.layout", "layout.json", 1))

        entered = threading.Event()
        release = threading.Event()
        errors: list[BaseException] = []
        original_store_files = storage_service.store_document_files

        def blocking_store_files(*args, **kwargs):
            entered.set()
            release.wait(timeout=10)
            return original_store_files(*args, **kwargs)

        monkeypatch.setattr(storage_service, "store_document_files", blocking_store_files)
        monkeypatch.setattr(storage_service, "use_object_storage", lambda: False)

        def run_writer():
            try:
                storage_service.create_paper_reader_document(
                    username=username,
                    pdf_name="layout.pdf",
                    pdf_data=pdf_data,
                    json_name="layout.json",
                    json_data=json_data,
                    display_name="Layout Paper",
                )
            except BaseException as exc:
                errors.append(exc)

        rewind_done = threading.Event()
        rewind_errors: list[BaseException] = []

        def run_rewind():
            try:
                rewind_checkpoint(checkpoint.id, workspace=workspace)
            except BaseException as exc:
                rewind_errors.append(exc)
            finally:
                rewind_done.set()

        writer = threading.Thread(target=run_writer)
        writer.start()
        assert entered.wait(timeout=5)
        rewind_thread = threading.Thread(target=run_rewind)
        rewind_thread.start()
        assert not rewind_done.wait(timeout=0.2)
        release.set()
        writer.join(timeout=10)
        rewind_thread.join(timeout=10)
        assert rewind_done.is_set()

        assert errors == []
        assert rewind_errors == []
        head = store.head(workspace, "paper.layout", "layout.json")
        assert head is not None
        assert store.read_json(head) == expected
        assert json.loads((document_dir / "layout.json").read_text(encoding="utf-8")) == expected
    finally:
        shutil.rmtree(Path(root_dir) / document_id, ignore_errors=True)
        shutil.rmtree(Path(root_dir), ignore_errors=True)
        if "workspace" in locals():
            store.delete_workspaces([workspace])


@pytest.mark.parametrize("store", ["sqlalchemy"], indirect=True)
def test_rewind_waits_for_write_translation_store_writer(store, owned_workspace, monkeypatch):
    import os
    import threading

    from app.paper_reader import translation_service

    folder, workspace = owned_workspace
    task_id = os.path.basename(folder.rstrip(os.sep))
    v1 = {"version": 1, "file_name": "paper.md", "target_language": "zh-CN", "blocks": {"b1": {"translated_text": "v1"}}}
    v2 = {"version": 1, "file_name": "paper.md", "target_language": "zh-CN", "blocks": {"b1": {"translated_text": "v2"}}}
    store.put_json(workspace, "paper.translation", "translations", v1, writer_type="user", writer_id="alice")
    checkpoint = next(
        record
        for record in store.list_workspace_checkpoints(workspace)
        if record.artifact_kind == "paper.translation" and record.version_after == 1
    )
    store.put_json(workspace, "paper.translation", "translations", v2, writer_type="user", writer_id="alice")
    expected = store.read_json(store.get(workspace, "paper.translation", "translations", 1))

    entered = threading.Event()
    release = threading.Event()
    errors: list[BaseException] = []
    original_record = translation_service.record_paper_translation

    def blocking_record(*args, **kwargs):
        entered.set()
        release.wait(timeout=10)
        return original_record(*args, **kwargs)

    monkeypatch.setattr(translation_service, "record_paper_translation", blocking_record)

    def run_writer():
        try:
            translation_service.write_translation_store(
                "alice",
                task_id,
                {
                    "version": 1,
                    "file_name": "paper.md",
                    "target_language": "zh-CN",
                    "blocks": {"b1": {"translated_text": "v3"}},
                },
            )
        except BaseException as exc:
            errors.append(exc)

    rewind_done = threading.Event()
    rewind_errors: list[BaseException] = []

    def run_rewind():
        try:
            rewind_checkpoint(checkpoint.id, workspace=workspace)
        except BaseException as exc:
            rewind_errors.append(exc)
        finally:
            rewind_done.set()

    writer = threading.Thread(target=run_writer)
    writer.start()
    assert entered.wait(timeout=5)
    rewind_thread = threading.Thread(target=run_rewind)
    rewind_thread.start()
    assert not rewind_done.wait(timeout=0.1)
    release.set()
    writer.join(timeout=10)
    rewind_thread.join(timeout=10)

    assert rewind_done.is_set()
    assert errors == []
    assert rewind_errors == []
    head = store.head(workspace, "paper.translation", "translations")
    assert head is not None
    assert store.read_json(head) == expected
    import json

    store_path = Path(translation_service.get_translation_store_path("alice", task_id))
    assert json.loads(store_path.read_text(encoding="utf-8")) == {**expected, "input_lineage": head.input_lineage}


def test_rewind_waits_for_complete_paper_reader_parse_layout_writer(store, owned_workspace, monkeypatch):
    import json
    import shutil
    import threading

    from app.kernel.artifact_legacy import record_paper_layout
    from app.paper_reader import storage_service

    _folder, _workspace = owned_workspace
    username = "alice"
    pdf_data = b"%PDF-1.4 parse layout"
    payload_v1 = {
        "pdf_info": [
            {
                "page_idx": 0,
                "page_size": [612, 792],
                "para_blocks": [
                    {"index": 1, "type": "text", "bbox": [72, 96, 320, 128], "content": "v1"}
                ],
            }
        ]
    }
    payload_v2 = {
        "pdf_info": [
            {
                "page_idx": 0,
                "page_size": [600, 800],
                "para_blocks": [
                    {"index": 1, "type": "text", "bbox": [72, 96, 320, 128], "content": "v2"}
                ],
            }
        ]
    }
    root_dir = storage_service.get_paper_reader_root_dir(username)
    try:
        monkeypatch.setattr(storage_service, "use_object_storage", lambda: False)
        draft = storage_service.create_paper_reader_draft(
            username=username,
            pdf_name="parse-layout.pdf",
            pdf_data=pdf_data,
            display_name="Parse Layout",
        )
        document_id = draft.task_id
        document_dir = Path(root_dir) / document_id
        workspace = workspace_for_task_folder(str(document_dir))
        record_paper_layout(str(document_dir), "parse-layout.json", payload_v1, producer="user")
        checkpoint = next(
            record
            for record in store.list_workspace_checkpoints(workspace)
            if record.artifact_kind == "paper.layout" and record.version_after == 1
        )
        record_paper_layout(str(document_dir), "parse-layout.json", payload_v2, producer="user")
        expected = store.read_json(store.get(workspace, "paper.layout", "parse-layout.json", 1))

        entered = threading.Event()
        release = threading.Event()
        errors: list[BaseException] = []
        original_store_files = storage_service.store_document_files

        def blocking_store_files(*args, **kwargs):
            entered.set()
            release.wait(timeout=10)
            return original_store_files(*args, **kwargs)

        monkeypatch.setattr(storage_service, "store_document_files", blocking_store_files)

        def run_writer():
            try:
                storage_service.complete_paper_reader_parse(
                    username=username,
                    document_id=document_id,
                    layout_json=json.dumps(payload_v2).encode("utf-8"),
                    payload=payload_v2,
                    parse_task_id="parse-task-1",
                    pages=1,
                )
            except BaseException as exc:
                errors.append(exc)

        rewind_done = threading.Event()
        rewind_errors: list[BaseException] = []

        def run_rewind():
            try:
                rewind_checkpoint(checkpoint.id, workspace=workspace)
            except BaseException as exc:
                rewind_errors.append(exc)
            finally:
                rewind_done.set()

        writer = threading.Thread(target=run_writer)
        writer.start()
        assert entered.wait(timeout=5)
        rewind_thread = threading.Thread(target=run_rewind)
        rewind_thread.start()
        assert not rewind_done.wait(timeout=0.2)
        release.set()
        writer.join(timeout=10)
        rewind_thread.join(timeout=10)

        assert rewind_done.is_set()
        assert errors == []
        assert rewind_errors == []
        head = store.head(workspace, "paper.layout", "parse-layout.json")
        assert head is not None
        assert store.read_json(head) == expected
        assert json.loads((document_dir / "parse-layout.json").read_text(encoding="utf-8")) == expected
    finally:
        shutil.rmtree(root_dir, ignore_errors=True)
        if "workspace" in locals():
            store.delete_workspaces([workspace])


def test_agent_note_writes_filter_and_limit_by_group(store, owned_workspace):
    _folder, workspace = owned_workspace
    note = (workspace, "note.final", "note")
    start = _utc_now_naive() - timedelta(minutes=1)
    for index in range(22):
        store.put_text(
            *note, str(index), writer_id="token:agent", group_id=f"g{index}",
            created_at=start + timedelta(seconds=index),
        )
    store.put_text(*note, "again", writer_id="token:agent", group_id="g21")
    store.put_text(*note, "user", writer_id="alice")
    store.put_text(*note, "run", writer_type="run", writer_id="run-1", run_id="run-1")
    store.put_text(workspace, "note.chapter", "one", "chapter", writer_id="token:agent")

    records = store.list_agent_note_writes("alice", start)
    assert [record.group_id for record in records] == [f"g{i}" for i in range(21, 1, -1)]
    assert [record.group_id for record in store.list_agent_note_writes("alice", start + timedelta(seconds=20))] == ["g21"]
    for other in ("ali_e", "al%", "ali"):
        assert store.list_agent_note_writes(other, start) == []


def test_version_before_uses_the_head_version_and_falls_back_to_max_version(store, task_workspace):
    _folder, workspace = task_workspace
    key = (workspace, "note.final", "note")
    first = store.put_text(*key, "user body")
    kept = store.put_text(*key, "generated", status="superseded", producer="user:generate")
    later = store.put_text(*key, "agent line", producer="user:replace")
    staged = store.put_text(*key, "candidate", status="staged")

    records = {record.artifact_id: record for record in store.list_workspace_checkpoints(workspace)}
    assert (records[first.id].version_before, records[first.id].version_after) == (None, 1)
    assert (records[kept.id].version_before, records[kept.id].version_after) == (1, 2)
    assert (records[later.id].version_before, records[later.id].version_after) == (1, 3)
    assert (records[staged.id].version_before, records[staged.id].version_after) == (3, 4)

    store.supersede_head(*key)
    after_retire = store.put_text(*key, "retired replacement", status="superseded")
    assert store.head(*key) is None
    records = {record.artifact_id: record for record in store.list_workspace_checkpoints(workspace)}
    assert (records[after_retire.id].version_before, records[after_retire.id].version_after) == (4, 5)


def test_batch_writes_use_the_previous_accepted_version_as_head(store, task_workspace):
    _folder, workspace = task_workspace
    key = (workspace, "note.outline", "outline")
    store.put_text(*key, "v1", writer_type="user", writer_id="u")
    entries = [
        BytesArtifact(kind="note.outline", key="outline", data=b"v2", media_type="text/plain"),
        BytesArtifact(
            kind="note.outline", key="outline", data=b"kept", media_type="text/plain", status="superseded"
        ),
        BytesArtifact(kind="note.outline", key="outline", data=b"v4", media_type="text/plain"),
    ]
    written = store.put_bytes_batch(workspace, entries, group_id="batch-head")

    records = sorted(store.list_group_checkpoints(workspace, "batch-head"), key=lambda record: record.version_after)
    assert [record.version_after for record in records] == [2, 3, 4]
    assert [record.version_before for record in records] == [1, 2, 2]
    assert [artifact.version for artifact in written] == [2, 3, 4]


def test_adopted_note_body_keeps_acceptance_without_kept_aside_marker(store, task_workspace):
    folder, workspace = task_workspace
    key = (workspace, "note.final", "note")
    store.put_text(*key, "user body", validation_report={"file_name": "note.md"})
    report = {
        "file_name": "note.md",
        "acceptance": {"passed": True, "issues": []},
        "kept_aside": True,
    }
    kept = store.put_text(
        *key,
        "generated",
        status="superseded",
        producer="user:generate",
        validation_report=report,
        group_id="generation",
    )
    checkpoint = next(
        record for record in store.list_workspace_checkpoints(workspace) if record.group_id == "generation"
    )

    rewind_checkpoint(checkpoint.id, workspace=workspace)
    rewound = store.head(*key)
    assert store.read_text(rewound) == "generated"
    assert rewound.status == "accepted"
    assert rewound.validation_report == {"file_name": "note.md", "acceptance": {"passed": True, "issues": []}}

    restored = restore_artifact_head(folder, kept)
    assert store.read_text(restored) == "generated"
    assert restored.validation_report == {"file_name": "note.md", "acceptance": {"passed": True, "issues": []}}


def test_previous_restorable_version_ignores_kept_aside_drafts(store, task_workspace):
    _folder, workspace = task_workspace
    key = (workspace, "note.final", "note")
    good = store.put_text(
        *key, "effective body", validation_report={"file_name": "note.md", "acceptance": {"passed": True}}
    )
    store.put_text(
        *key,
        "generated draft",
        status="superseded",
        producer="user:generate",
        validation_report={
            "file_name": "note.md",
            "acceptance": {"passed": True},
            "kept_aside": True,
        },
    )
    failed = store.put_text(
        *key, "failed body", validation_report={"file_name": "note.md", "acceptance": {"passed": False}}
    )

    assert previous_restorable_version(failed, store.history(*key)).id == good.id
