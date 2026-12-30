"""Checkpoints (OpRecord) and rewind/undo: restore artifacts to a recorded write moment.

Every artifact write appends an ``op_records`` row with its writer, run, before/after
versions and ``group_id``. ``rewind_checkpoint`` restores every artifact touched by the
checkpoint's group to the version recorded there; ``undo_group`` restores each artifact's
pre-group version. Both write a new accepted version when the current head differs and
report the conflict, then apply the kind's projection hook inside the same critical section.
"""

from __future__ import annotations

import hashlib
import json
from contextlib import ExitStack
from dataclasses import dataclass
from typing import Any
from uuid import uuid4

from app.kernel.artifact_legacy import STEPWISE_REGENERATION_KEY
from app.kernel.artifacts import (
    AgentNoteWrite,
    Artifact,
    ArtifactContentGone,
    BaseArtifactStore,
    OpContext,
    OpRecord,
    PreparedArtifact,
    artifact_ref,
    get_artifact_store,
    without_kept_aside,
)
from app.kernel.rewind_registry import (
    apply_rewind_hooks,
    is_rewindable_kind,
    rewind_lock_for,
)


class CheckpointError(RuntimeError):
    """Base error for checkpoint operations."""


class CheckpointNotFound(CheckpointError):
    """No op record has that checkpoint id in the expected workspace."""


class CheckpointUnavailable(CheckpointError):
    """The checkpoint cannot be restored against the current workspace state."""


class CheckpointUnsupported(CheckpointError):
    """An artifact kind has no projection hook and cannot be rewound safely."""


@dataclass(frozen=True)
class RewindHead:
    kind: str
    key: str
    version: int | None
    digest: str | None


@dataclass(frozen=True)
class RewindChange:
    kind: str
    key: str
    target_version: int
    head_version: int | None


@dataclass(frozen=True)
class RewindConflict:
    kind: str
    key: str
    previous_head_version: int | None
    target_version: int
    new_version: int


@dataclass(frozen=True)
class RewindResult:
    checkpoint_id: str
    group_id: str
    rewind_group_id: str
    changes: list[RewindChange]
    conflicts: list[RewindConflict]


@dataclass(frozen=True)
class UndoResult:
    group_id: str
    undo_group_id: str
    changes: list[RewindChange]
    conflicts: list[RewindConflict]


def _same_content(first: Artifact, second: Artifact) -> bool:
    left = first.content_ref or {}
    right = second.content_ref or {}
    if left.get("type") != right.get("type"):
        return False
    left_sha = left.get("sha256")
    right_sha = right.get("sha256")
    if left_sha and right_sha:
        if left_sha != right_sha:
            return False
        if left.get("type") == "reference":
            return left.get("path") == right.get("path")
        return True
    return left == right


_PAGE_ANALYSIS_KINDS = frozenset({"slides.page_analysis", "recording.page_analysis"})
REGENERATED_MEDIA_MESSAGE = (
    "幻灯片/帧已重新生成，请使用重新生成恢复 "
    "(slides/frames were regenerated; use regeneration to restore)"
)
ArtifactIndex = dict[tuple[str, str, int], Artifact]


def _artifact_index(artifacts: list[Artifact]) -> ArtifactIndex:
    return {(artifact.kind, artifact.key, artifact.version): artifact for artifact in artifacts}


def _is_stepwise_artifact(artifact: Artifact) -> bool:
    lineage = artifact.input_lineage
    return isinstance(lineage, dict) and bool(lineage.get(STEPWISE_REGENERATION_KEY))


def _group_is_stepwise_regeneration(group_ops: list[Any], artifacts_index: ArtifactIndex) -> bool:
    for record in group_ops:
        if record.artifact_kind not in _PAGE_ANALYSIS_KINDS:
            continue
        artifact = artifacts_index.get(
            (record.artifact_kind, record.artifact_key, record.version_after)
        )
        if artifact is not None and _is_stepwise_artifact(artifact):
            return True
    return False


def _latest_stepwise_page_analysis_versions(artifacts: list[Artifact]) -> dict[str, int]:
    versions: dict[str, int] = {}
    for artifact in artifacts:
        if artifact.kind in _PAGE_ANALYSIS_KINDS and _is_stepwise_artifact(artifact):
            versions[artifact.kind] = max(versions.get(artifact.kind, 0), artifact.version)
    return versions


def _rewind_target_version(
    store: Any,
    workspace: str,
    record: Any,
    artifacts_index: ArtifactIndex | None = None,
    *,
    undo: bool = False,
) -> int | None:
    version = record.version_before if undo else record.version_after
    while version is not None and version > 0:
        target = (
            artifacts_index.get((record.artifact_kind, record.artifact_key, version))
            if artifacts_index is not None
            else store.get(workspace, record.artifact_kind, record.artifact_key, version)
        )
        # A gap marks a cleaned checkpoint whose availability the caller reports.
        if target is None or target.status not in ("staged", "rejected"):
            return version
        version = record.version_before if version == record.version_after else version - 1
    return None


def _regeneration_block_reason(
    store: Any,
    workspace: str,
    group_ops: list[Any],
    targets: dict[tuple[str, str], int | None],
    *,
    artifacts_index: ArtifactIndex | None = None,
    latest_stepwise_versions: dict[str, int] | None = None,
) -> str | None:
    page_pairs = {
        (record.artifact_kind, record.artifact_key)
        for record in group_ops
        if record.artifact_kind in _PAGE_ANALYSIS_KINDS
    }
    if not page_pairs:
        return None
    artifacts = list(artifacts_index.values()) if artifacts_index is not None else store.list_artifacts([workspace])
    index = artifacts_index if artifacts_index is not None else _artifact_index(artifacts)
    if _group_is_stepwise_regeneration(group_ops, index):
        return REGENERATED_MEDIA_MESSAGE
    latest = (
        latest_stepwise_versions
        if latest_stepwise_versions is not None
        else _latest_stepwise_page_analysis_versions(artifacts)
    )
    for kind, key in page_pairs:
        latest_version = latest.get(kind)
        if latest_version is None:
            continue
        target_version = targets.get((kind, key))
        if target_version is None or target_version < latest_version:
            return REGENERATED_MEDIA_MESSAGE
    return None


def checkpoint_rewindability(
    record: Any,
    *,
    store: Any | None = None,
    group_ops: list[Any] | None = None,
    artifacts_index: ArtifactIndex | None = None,
    latest_stepwise_versions: dict[str, int] | None = None,
) -> tuple[bool, str | None]:
    """Whether a checkpoint can be rewound now, with the reason when it cannot."""
    store = store or get_artifact_store()
    workspace = record.workspace
    ops = group_ops if group_ops is not None else (store.list_group_checkpoints(workspace, record.group_id) or [record])
    if artifacts_index is None:
        artifacts_index = _artifact_index(store.list_artifacts([workspace]))
    latest_per_artifact: dict[tuple[str, str], Any] = {}
    for item in ops:
        pair = (item.artifact_kind, item.artifact_key)
        previous = latest_per_artifact.get(pair)
        if previous is None or item.version_after >= previous.version_after:
            latest_per_artifact[pair] = item
    targets = {
        pair: _rewind_target_version(store, workspace, item, artifacts_index)
        for pair, item in latest_per_artifact.items()
        if pair[0] in _PAGE_ANALYSIS_KINDS
    }
    reason = _regeneration_block_reason(
        store,
        workspace,
        ops,
        targets,
        artifacts_index=artifacts_index,
        latest_stepwise_versions=latest_stepwise_versions,
    )
    if reason is not None:
        return False, reason
    for kind, _key in latest_per_artifact:
        if not is_rewindable_kind(kind):
            return False, f"No rewind projection is registered for artifact kind {kind!r}"
    return True, None


def checkpoint_rewindability_map(
    records: list[Any],
    *,
    all_records: list[Any] | None = None,
    store: Any | None = None,
) -> dict[str, tuple[bool, str | None]]:
    """Rewindability for a listing window, using one artifact index per workspace."""
    if not records:
        return {}
    store = store or get_artifact_store()
    source_records = all_records if all_records is not None else records
    needed_groups = {(record.workspace, record.group_id) for record in records}
    group_ops: dict[tuple[str, str], list[Any]] = {key: [] for key in needed_groups}
    for record in source_records:
        key = (record.workspace, record.group_id)
        if key in group_ops:
            group_ops[key].append(record)
    workspaces = {record.workspace for record in records}
    artifacts = {
        workspace: _artifact_index(store.list_artifacts([workspace]))
        for workspace in workspaces
    }
    latest_by_workspace = {
        workspace: _latest_stepwise_page_analysis_versions(list(index.values()))
        for workspace, index in artifacts.items()
    }
    results: dict[str, tuple[bool, str | None]] = {}
    group_results: dict[tuple[str, str], tuple[bool, str | None]] = {}
    for record in records:
        key = (record.workspace, record.group_id)
        if key not in group_results:
            ops = group_ops[key] or [record]
            group_results[key] = checkpoint_rewindability(
                record,
                store=store,
                group_ops=ops,
                artifacts_index=artifacts[record.workspace],
                latest_stepwise_versions=latest_by_workspace[record.workspace],
            )
        results[record.id] = group_results[key]
    return results


def _enter_known_projection_locks(stack: ExitStack, workspace: str, pairs: list[tuple[str, str]]) -> None:
    seen_factories: set[object] = set()
    for kind in sorted({kind for kind, _key in pairs}):
        factory = rewind_lock_for(kind)
        if factory is not None and factory not in seen_factories:
            seen_factories.add(factory)
            stack.enter_context(factory(workspace))


def _ensure_rewindable_kinds(pairs: list[tuple[str, str]]) -> None:
    for kind in sorted({kind for kind, _key in pairs}):
        if not is_rewindable_kind(kind):
            raise CheckpointUnsupported(f"No rewind projection is registered for artifact kind {kind!r}")


def _rewind_heads(
    store: BaseArtifactStore, workspace: str, targets: dict[tuple[str, str], int | None]
) -> dict[tuple[str, str], Artifact | None]:
    return {pair: store.head(workspace, *pair) for pair, version in sorted(targets.items()) if version is not None}


def _head_baseline(heads: dict[tuple[str, str], Artifact | None]) -> list[RewindHead]:
    baseline = []
    for (kind, key), head in heads.items():
        if head is None:
            baseline.append(RewindHead(kind, key, None, None))
            continue
        # Autosaves can replace the content reference while keeping the same artifact version.
        ref = json.dumps(head.content_ref, sort_keys=True, separators=(",", ":"))
        baseline.append(RewindHead(kind, key, head.version, hashlib.sha256(ref.encode()).hexdigest()))
    return baseline


def _write_restored_versions(
    store: BaseArtifactStore,
    workspace: str,
    planned: list[tuple[PreparedArtifact, int, int | None]],
    source: str,
    op: OpContext,
) -> list[Artifact]:
    try:
        return store._write_prepared_batch(workspace, [item[0] for item in planned], op=op)
    except ArtifactContentGone as exc:
        version = next(version for item, version, _ in planned if item is exc.item)
        raise CheckpointUnavailable(
            f"{source} target {exc.item.kind}/{exc.item.key} v{version} is no longer available"
        ) from exc


def rewind_checkpoint(
    checkpoint_id: str,
    *,
    workspace: str | None = None,
    writer_type: str = "user",
    writer_id: str = "user",
    run_id: str | None = None,
    group_id: str | None = None,
    expected_heads: list[RewindHead] | None = None,
) -> RewindResult:
    """Restore the checkpoint's artifact group to the versions recorded at that moment.

    Rewinding twice with no new writes calls the projection hooks for the current heads so a
    missing or stale file projection is repaired. Rewinding page analysis across a stepwise
    media regeneration raises ``CheckpointUnavailable`` with the regeneration message. A
    checkpoint whose target version was cleaned raises ``CheckpointUnavailable``; an unknown
    checkpoint raises ``CheckpointNotFound``.
    """
    store = get_artifact_store()
    checkpoint = store.get_checkpoint(checkpoint_id)
    if checkpoint is None or (workspace is not None and checkpoint.workspace != workspace):
        raise CheckpointNotFound(checkpoint_id)
    group_ops = store.list_group_checkpoints(checkpoint.workspace, checkpoint.group_id) or [checkpoint]
    latest_per_artifact: dict[tuple[str, str], Any] = {}
    for record in group_ops:
        pair = (record.artifact_kind, record.artifact_key)
        previous = latest_per_artifact.get(pair)
        if previous is None or record.version_after >= previous.version_after:
            latest_per_artifact[pair] = record

    with ExitStack() as stack:
        _enter_known_projection_locks(stack, checkpoint.workspace, list(latest_per_artifact))
        rewind_targets = {
            pair: _rewind_target_version(store, checkpoint.workspace, record)
            for pair, record in latest_per_artifact.items()
        }
        reason = _regeneration_block_reason(
            store,
            checkpoint.workspace,
            group_ops,
            rewind_targets,
        )
        if reason is not None:
            raise CheckpointUnavailable(reason)
        _ensure_rewindable_kinds(list(latest_per_artifact))
        heads = _rewind_heads(store, checkpoint.workspace, rewind_targets)
        if expected_heads is not None and expected_heads != _head_baseline(heads):
            raise CheckpointUnavailable("预览后内容已变化，请重新发起回溯提案并重新审阅。")
        planned: list[tuple[PreparedArtifact, int, int | None]] = []
        unchanged: list[RewindChange] = []
        unchanged_heads: list[Artifact] = []
        for kind, key in sorted(latest_per_artifact):
            target_version = rewind_targets[(kind, key)]
            if target_version is None:
                continue
            target = store.get(checkpoint.workspace, kind, key, target_version)
            if target is None:
                raise CheckpointUnavailable(
                    f"Checkpoint {checkpoint_id} target {kind}/{key} v{target_version} is no longer available"
                )
            head = heads[(kind, key)]
            head_version = head.version if head is not None else None
            if head is not None and _same_content(head, target) and head.version >= target.version:
                unchanged.append(RewindChange(kind, key, target.version, head.version))
                unchanged_heads.append(head)
                continue
            prepared = PreparedArtifact(
                kind=kind,
                key=key,
                content_ref=dict(target.content_ref or {}),
                reused_from=target.id,
                schema_version=target.schema_version,
                status="accepted",
                validation_report=without_kept_aside(target.validation_report),
                producer=f"rewind:{checkpoint_id}",
                input_lineage={
                    "inputs": [artifact_ref(target)],
                    "rewind": {"checkpoint_id": checkpoint_id, "target_version": target.version},
                },
                params_hash=target.params_hash,
            )
            planned.append((prepared, target.version, head_version))

        rewind_group_id = group_id or str(uuid4())
        if not planned:
            apply_rewind_hooks(checkpoint.workspace, unchanged_heads)
            return RewindResult(
                checkpoint_id=checkpoint_id,
                group_id=checkpoint.group_id,
                rewind_group_id=rewind_group_id,
                changes=unchanged,
                conflicts=[],
            )

        written = _write_restored_versions(
            store,
            checkpoint.workspace,
            planned,
            f"Checkpoint {checkpoint_id}",
            op=OpContext(
                writer_type=writer_type,
                writer_id=writer_id,
                run_id=run_id,
                group_id=rewind_group_id,
            ),
        )
        apply_rewind_hooks(checkpoint.workspace, written)
        apply_rewind_hooks(checkpoint.workspace, unchanged_heads)
        changes = list(unchanged)
        conflicts: list[RewindConflict] = []
        for (prepared, target_version, previous_head_version), artifact in zip(planned, written, strict=True):
            changes.append(
                RewindChange(prepared.kind, prepared.key, target_version, artifact.version)
            )
            if previous_head_version is not None:
                conflicts.append(
                    RewindConflict(
                        kind=prepared.kind,
                        key=prepared.key,
                        previous_head_version=previous_head_version,
                        target_version=target_version,
                        new_version=artifact.version,
                    )
                )
        return RewindResult(
            checkpoint_id=checkpoint_id,
            group_id=checkpoint.group_id,
            rewind_group_id=rewind_group_id,
            changes=changes,
            conflicts=conflicts,
        )


def agent_note_write_undoable(store: BaseArtifactStore, write: AgentNoteWrite) -> bool:
    if not write.is_head:
        return False
    # Group undo restores every touched artifact, including companions of the note.
    records = store.list_group_checkpoints(write.workspace, write.group_id)
    targets = _undo_targets(store, write.workspace, records)
    if _regeneration_block_reason(store, write.workspace, records, targets):
        return False
    return bool(records) and all(
        version is not None and is_rewindable_kind(kind) and store.get(write.workspace, kind, key, version) is not None
        for (kind, key), version in targets.items()
    )


def _undo_targets(
    store: BaseArtifactStore, workspace: str, records: list[OpRecord]
) -> dict[tuple[str, str], int | None]:
    targets: dict[tuple[str, str], int | None] = {}
    for record in records:
        pair = (record.artifact_kind, record.artifact_key)
        if pair not in targets:
            targets[pair] = _rewind_target_version(store, workspace, record, undo=True)
    return targets


def undo_group(
    group_id: str,
    *,
    workspace: str | None = None,
    writer_type: str = "user",
    writer_id: str = "user",
    run_id: str | None = None,
    undo_group_id: str | None = None,
) -> UndoResult:
    """Undo one write group by restoring each touched artifact to its ``version_before``.

    Later writes are preserved: when the current head differs, a new accepted version equal to
    the pre-group content is written and reported in ``conflicts``. Hooks run inside the same
    critical section, and a no-op undo still calls them for the current heads. A group that
    created an artifact with no earlier version, or a stepwise regeneration media group, raises
    ``CheckpointUnavailable``.
    """
    store = get_artifact_store()
    records = store.list_checkpoints_by_group(group_id)
    if workspace is not None:
        records = [record for record in records if record.workspace == workspace]
    if not records:
        raise CheckpointNotFound(group_id)
    target_workspace = records[0].workspace

    with ExitStack() as stack:
        pairs = [(record.artifact_kind, record.artifact_key) for record in records]
        _enter_known_projection_locks(stack, target_workspace, pairs)
        undo_targets = _undo_targets(store, target_workspace, records)
        reason = _regeneration_block_reason(
            store,
            target_workspace,
            records,
            undo_targets,
        )
        if reason is not None:
            raise CheckpointUnavailable(reason)
        _ensure_rewindable_kinds(list(undo_targets))
        planned: list[tuple[PreparedArtifact, int, int | None]] = []
        unchanged: list[RewindChange] = []
        unchanged_heads: list[Artifact] = []
        for (kind, key), target_version in sorted(undo_targets.items()):
            if target_version is None:
                raise CheckpointUnavailable(
                    f"Group {group_id} created {kind}/{key} and has no earlier version to restore"
                )
            target = store.get(target_workspace, kind, key, target_version)
            if target is None:
                raise CheckpointUnavailable(
                    f"Group {group_id} target {kind}/{key} v{target_version} is no longer available"
                )
            head = store.head(target_workspace, kind, key)
            head_version = head.version if head is not None else None
            if head is not None and _same_content(head, target) and head.version >= target.version:
                unchanged.append(RewindChange(kind, key, target.version, head.version))
                unchanged_heads.append(head)
                continue
            prepared = PreparedArtifact(
                kind=kind,
                key=key,
                content_ref=dict(target.content_ref or {}),
                reused_from=target.id,
                schema_version=target.schema_version,
                status="accepted",
                validation_report=without_kept_aside(target.validation_report),
                producer=f"undo:{group_id}",
                input_lineage={
                    "inputs": [artifact_ref(target)],
                    "undo": {"group_id": group_id, "target_version": target.version},
                },
                params_hash=target.params_hash,
            )
            planned.append((prepared, target.version, head_version))

        undone_group_id = undo_group_id or str(uuid4())
        if not planned:
            apply_rewind_hooks(target_workspace, unchanged_heads)
            return UndoResult(
                group_id=group_id,
                undo_group_id=undone_group_id,
                changes=unchanged,
                conflicts=[],
            )

        written = _write_restored_versions(
            store,
            target_workspace,
            planned,
            f"Group {group_id}",
            op=OpContext(
                writer_type=writer_type,
                writer_id=writer_id,
                run_id=run_id,
                group_id=undone_group_id,
            ),
        )
        apply_rewind_hooks(target_workspace, written)
        apply_rewind_hooks(target_workspace, unchanged_heads)
        changes = list(unchanged)
        conflicts: list[RewindConflict] = []
        for (prepared, target_version, previous_head_version), artifact in zip(planned, written, strict=True):
            changes.append(RewindChange(prepared.kind, prepared.key, target_version, artifact.version))
            if previous_head_version is not None:
                conflicts.append(
                    RewindConflict(
                        kind=prepared.kind,
                        key=prepared.key,
                        previous_head_version=previous_head_version,
                        target_version=target_version,
                        new_version=artifact.version,
                    )
                )
        return UndoResult(
            group_id=group_id,
            undo_group_id=undone_group_id,
            changes=changes,
            conflicts=conflicts,
        )
