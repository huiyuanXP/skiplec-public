"""List and restore checkpoints in a caller's own workspace."""

from __future__ import annotations

from dataclasses import asdict

from pydantic import BaseModel, Field

from app.kernel import operations as ops
from app.kernel.artifact_operations import WorkspaceInput, _diff, owned_workspace
from app.kernel.artifacts import OpRecord, get_artifact_store
from app.kernel.checkpoints import (
    CheckpointNotFound,
    CheckpointUnavailable,
    CheckpointUnsupported,
    RewindHead,
    _head_baseline,
    _regeneration_block_reason,
    _rewind_heads,
    _rewind_target_version,
    checkpoint_rewindability_map,
    rewind_checkpoint,
)
from app.kernel.proposals import ProposalPreview, preview
from app.kernel.retention import workspace_owned_by


class ListCheckpoints(WorkspaceInput):
    limit: int = Field(default=100, ge=1, le=500)


class CheckpointResponse(BaseModel):
    id: str
    workspace: str
    artifact_id: str
    kind: str
    key: str
    version_before: int | None
    version_after: int
    writer_type: str
    writer_id: str
    run_id: str | None
    group_id: str
    created_at: str
    rewindable: bool
    rewind_reason: str | None = None


class CheckpointList(BaseModel):
    checkpoints: list[CheckpointResponse]


@ops.operation(
    "checkpoint.list",
    description="List write checkpoints of one owned workspace, newest first, including rewind availability.",
    input=ListCheckpoints,
    output=CheckpointList,
    scope="checkpoints:read",
    side_effect="read",
    idempotent=True,
    undo="none",
    mode="sync",
    resolve=owned_workspace,
)
def list_checkpoints(request: ListCheckpoints, call: ops.OperationCall) -> CheckpointList:
    store = get_artifact_store()
    records = store.list_workspace_checkpoints(call.target)
    window = list(reversed(records[-request.limit:]))
    rewindability = checkpoint_rewindability_map(window, all_records=records, store=store)
    checkpoints = [
        CheckpointResponse(
            id=record.id,
            workspace=record.workspace,
            artifact_id=record.artifact_id,
            kind=record.artifact_kind,
            key=record.artifact_key,
            version_before=record.version_before,
            version_after=record.version_after,
            writer_type=record.writer_type,
            writer_id=record.writer_id,
            run_id=record.run_id,
            group_id=record.group_id,
            created_at=record.created_at.isoformat(),
            rewindable=rewindability[record.id][0],
            rewind_reason=rewindability[record.id][1],
        )
        for record in window
    ]
    return CheckpointList(checkpoints=checkpoints)


class RewindCheckpoint(ops.OperationInput):
    checkpoint_id: str
    workspace: str | None = Field(default=None, max_length=1024)
    expected_heads: list[RewindHead] | None = None


class RewindChangeResponse(BaseModel):
    kind: str
    key: str
    target_version: int
    head_version: int | None


class RewindConflictResponse(BaseModel):
    kind: str
    key: str
    previous_head_version: int | None
    target_version: int
    new_version: int


class RewindResponse(BaseModel):
    checkpoint_id: str
    group_id: str
    rewind_group_id: str
    changes: list[RewindChangeResponse]
    conflicts: list[RewindConflictResponse]


class UndoResponse(BaseModel):
    group_id: str
    undo_group_id: str
    changes: list[RewindChangeResponse]
    conflicts: list[RewindConflictResponse]


@ops.workspace_locator("checkpoint_id")
def _checkpoint_workspace(checkpoint_id: str, caller: ops.OperationCaller) -> str | None:
    record = get_artifact_store().get_checkpoint(checkpoint_id)
    return record.workspace if record is not None else None


def _owned_checkpoint(request: RewindCheckpoint, caller: ops.OperationCaller) -> OpRecord:
    record = get_artifact_store().get_checkpoint(request.checkpoint_id)
    if record is None:
        raise ops.not_found("Checkpoint not found")
    if not workspace_owned_by(record.workspace, caller.user.username):
        raise ops.not_found("Workspace not found")
    if request.workspace is not None and request.workspace != record.workspace:
        raise ops.not_found("Checkpoint not found")
    return record


@preview("checkpoint.rewind")
def _preview_rewind(request: RewindCheckpoint, target: OpRecord, caller: ops.OperationCaller) -> ProposalPreview:
    store = get_artifact_store()
    workspace = target.workspace
    group = store.list_group_checkpoints(workspace, target.group_id) or [target]
    latest = {
        (record.artifact_kind, record.artifact_key): record
        for record in sorted(group, key=lambda record: record.version_after)
    }
    versions = {pair: _rewind_target_version(store, workspace, record) for pair, record in latest.items()}
    reason = _regeneration_block_reason(store, workspace, group, versions)
    if reason is not None:
        raise ops.conflict(reason)

    heads = _rewind_heads(store, workspace, versions)
    patches = []
    for (kind, key), version in sorted(versions.items()):
        if version is None:
            continue
        after = store.get(workspace, kind, key, version)
        if after is None:
            raise ops.conflict(f"Checkpoint {target.id} target {kind}/{key} v{version} is no longer available")
        head = heads[(kind, key)]
        if head is None:
            patches.append(f"{kind}/{key}: (none) -> v{version}")
            continue
        try:
            patch = _diff(store, head, after)
        except ops.OperationError as exc:
            if exc.status_code != 422:
                raise
            patch = ""
        patches.append(patch or f"{kind}/{key}: v{head.version} -> v{version}")
    return ProposalPreview("\n".join(patches), {"expected_heads": [asdict(head) for head in _head_baseline(heads)]})


@ops.operation(
    "checkpoint.rewind",
    description="Restore the artifacts touched by a checkpoint group to the recorded versions.",
    input=RewindCheckpoint,
    output=RewindResponse,
    scope="checkpoints:write",
    side_effect="write",
    idempotent=True,
    undo="head",
    mode="sync",
    resolve=_owned_checkpoint,
)
def rewind(request: RewindCheckpoint, call: ops.OperationCall) -> RewindResponse:
    write = call.write
    assert write is not None
    try:
        result = rewind_checkpoint(
            request.checkpoint_id,
            workspace=call.target.workspace,
            writer_type=write.writer_type,
            writer_id=write.writer_id,
            run_id=write.run_id,
            group_id=write.group_id,
            expected_heads=request.expected_heads,
        )
    except CheckpointNotFound:
        raise ops.not_found("Checkpoint not found") from None
    except (CheckpointUnavailable, CheckpointUnsupported) as exc:
        raise ops.conflict(str(exc)) from None
    return RewindResponse.model_validate(result, from_attributes=True)
