"""Highlight undo against the versioned artifact store."""

from uuid import UUID

import pytest
from pydantic import TypeAdapter

from app.kernel.artifacts import get_artifact_store, workspace_for_task_folder
from app.notes.highlight_undo import (
    HIGHLIGHTS_KEY,
    HighlightTrack,
    HighlightUndoUnavailable,
    record_change,
    undo_change,
)


def _overlaps(left, right):
    return left["start"] < right["end"] and right["start"] < left["end"]


NOTE = HighlightTrack("note.highlights", frozenset({"start", "end"}), _overlaps, TypeAdapter(list[dict]))
PAPER = HighlightTrack("paper.highlights", frozenset(), _overlaps, TypeAdapter(list[dict]))
A = {"id": "a", "start": 0, "end": 10, "color": "yellow"}
B = {"id": "b", "start": 10, "end": 20, "color": "green"}
C = {"id": "c", "start": 20, "end": 30, "color": "pink"}
BLUE = A | {"color": "blue"}
MIDDLE = BLUE | {"id": "middle", "start": 3, "end": 6}


@pytest.fixture
def workspace(tmp_path):
    workspace = workspace_for_task_folder(str(tmp_path))
    yield workspace
    get_artifact_store().delete_workspaces([workspace])


@pytest.mark.parametrize(
    ("before", "after"),
    [
        ([B, C], [B, C, A]),
        ([B, A, C], [B, BLUE, C]),
        ([B, A, C], [A]),
        ([B, A, C], [B, A | {"id": "left", "end": 3}, A | {"id": "right", "start": 6}, C, MIDDLE]),
    ],
    ids=["create", "recolor", "delete-many", "split"],
)
def test_undo_restores_order_and_is_idempotent(workspace, before, after):
    group = record_change(workspace, NOTE, before, after, username="alice")
    assert UUID(group).hex == group
    store = get_artifact_store()
    baseline, change = store.list_workspace_checkpoints(workspace)
    assert baseline.group_id != change.group_id == group
    assert (change.version_before, change.version_after) == (1, 2)
    assert all((op.writer_type, op.writer_id) == ("user", "alice") for op in (baseline, change))
    head = store.head(workspace, NOTE.kind, HIGHLIGHTS_KEY)
    assert head.producer == "user"
    assert store.read_json(head) == after

    assert undo_change(workspace, NOTE, group, after) == before
    assert undo_change(workspace, NOTE, group, before) == before
    assert store.list_workspace_checkpoints(workspace) == [baseline, change]


def test_undo_create_after_erasure_or_lost_response_preserves_unrelated_additions(workspace):
    group = record_change(workspace, NOTE, [], [A], username="alice")
    assert undo_change(workspace, NOTE, group, []) == []
    assert undo_change(workspace, NOTE, group, [A, B]) == [B]
    assert undo_change(workspace, NOTE, group, [B]) == [B]


def test_successive_undos_with_recorded_inverse(workspace):
    first = record_change(workspace, NOTE, [], [A], username="alice")
    second = record_change(workspace, NOTE, [A], [BLUE], username="alice")
    assert len(get_artifact_store().list_workspace_checkpoints(workspace)) == 3
    restored = undo_change(workspace, NOTE, second, [BLUE])
    assert restored == [A]
    record_change(workspace, NOTE, [BLUE], restored, username="alice")
    assert undo_change(workspace, NOTE, first, restored) == []


def test_group_uses_first_and_last_versions_of_each_kind(workspace):
    group = record_change(workspace, NOTE, [A], [BLUE], username="alice")
    assert record_change(workspace, PAPER, [C], [], username="alice", group_id=group) == group
    assert record_change(workspace, NOTE, [BLUE], [BLUE, B], username="alice", group_id=group) == group
    assert undo_change(workspace, NOTE, group, [BLUE, B]) == [A]
    assert undo_change(workspace, PAPER, group, []) == [C]


def test_conflict_on_one_item_preserves_whole_group(workspace):
    group = record_change(workspace, NOTE, [A], [BLUE, B], username="alice")
    assert undo_change(workspace, NOTE, group, [BLUE | {"color": "pink"}, B]) is None
    assert undo_change(workspace, NOTE, group, [A, B]) is None
    assert undo_change(workspace, NOTE, group, [BLUE]) is None


def test_merge_preserves_later_additions_edits_and_deletions(workspace):
    group = record_change(workspace, NOTE, [B, A, C], [B, C], username="alice")
    edited = B | {"color": "purple"}
    added = C | {"id": "added"}
    assert undo_change(workspace, NOTE, group, [added, edited]) == [edited, A, added]
    assert undo_change(workspace, NOTE, group, [added, A, edited]) == [added, A, edited]


def test_overlap_only_blocks_new_pairs(workspace):
    group = record_change(workspace, NOTE, [A, MIDDLE], [MIDDLE], username="alice")
    assert undo_change(workspace, NOTE, group, [MIDDLE]) == [A, MIDDLE]
    assert undo_change(workspace, NOTE, group, [MIDDLE | {"id": "new"}]) is None


def test_relocation_before_delete_becomes_its_own_baseline(workspace):
    record_change(workspace, NOTE, [], [A], username="alice")
    moved = A | {"start": 40, "end": 50}
    group = record_change(workspace, NOTE, [moved], [], username="alice")
    assert undo_change(workspace, NOTE, group, []) == [moved]


def test_recolor_undo_uses_current_position_for_restore_and_overlap(workspace):
    group = record_change(workspace, NOTE, [A], [BLUE], username="alice")
    moved = BLUE | {"start": 10, "end": 20}
    assert undo_change(workspace, NOTE, group, [moved, MIDDLE]) == [moved | {"color": "yellow"}, MIDDLE]
    assert undo_change(workspace, NOTE, group, [moved, B]) is None


def test_position_and_order_only_changes_write_nothing(workspace):
    moved = A | {"start": 40, "end": 50}
    assert record_change(workspace, NOTE, [A, B], [B, moved], username="alice") is None
    assert get_artifact_store().list_workspace_checkpoints(workspace) == []


def test_group_scoped_to_workspace_and_kind(workspace):
    group = record_change(workspace, NOTE, [A], [], username="alice")
    for target, track, token in [
        (workspace, NOTE, "missing"),
        (workspace, PAPER, group),
        (workspace + "-other", NOTE, group),
    ]:
        with pytest.raises(HighlightUndoUnavailable):
            undo_change(target, track, token, [])


@pytest.mark.parametrize("version", [1, 2])
def test_cleaned_snapshot_is_unavailable(workspace, version):
    group = record_change(workspace, NOTE, [A], [], username="alice")
    store = get_artifact_store()
    artifact = store.get(workspace, NOTE.kind, HIGHLIGHTS_KEY, version)
    assert store.delete_artifacts(workspace, [artifact.id]) == 1
    with pytest.raises(HighlightUndoUnavailable):
        undo_change(workspace, NOTE, group, [])


@pytest.mark.parametrize("content", ["broken json", "{}", '[{"id":"a"},{"id":"a"}]'])
def test_invalid_snapshot_is_unavailable(workspace, content):
    store = get_artifact_store()
    store.put_text(workspace, NOTE.kind, HIGHLIGHTS_KEY, content)
    store.put_json(workspace, NOTE.kind, HIGHLIGHTS_KEY, [], group_id="delete")
    with pytest.raises(HighlightUndoUnavailable):
        undo_change(workspace, NOTE, "delete", [])


def test_missing_snapshot_content_is_unavailable(workspace, monkeypatch):
    store = get_artifact_store()
    group = record_change(workspace, NOTE, [A], [], username="alice")
    reads = []

    def read_text(self, artifact, *, strict=False):
        reads.append(strict)
        return None

    monkeypatch.setattr(type(store), "read_text", read_text)
    with pytest.raises(HighlightUndoUnavailable):
        undo_change(workspace, NOTE, group, [])
    assert reads == [True]
