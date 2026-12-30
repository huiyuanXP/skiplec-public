"""Checkpoint, rewind and retention API mounted at `/api/checkpoints`."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import AwareDatetime, BaseModel, BeforeValidator, Field

from app.auth.dependencies import CurrentUser, get_current_user
from app.kernel.artifacts import get_artifact_store
from app.kernel.checkpoint_operations import CheckpointList, CheckpointResponse, RewindResponse, UndoResponse
from app.kernel.checkpoints import (
    CheckpointNotFound,
    CheckpointUnavailable,
    CheckpointUnsupported,
    agent_note_write_undoable,
    undo_group,
)
from app.kernel.operations import OperationCaller, execute_operation
from app.kernel.projection_locks import workspace_owner_task
from app.kernel.retention import RetentionForbidden, run_retention, workspace_owned_by
from app.kernel.storage_quota import get_storage_quota_bytes
from app.persistence.access_tokens import personal_token_labels
from app.persistence.locking import NamedLockTimeout
from app.shared.logger import get_logger
from app.shared.user_paths import is_task_folder_name

logger = get_logger(__name__)

router = APIRouter()


class AgentNoteWriteResponse(BaseModel):
    group_id: str
    task_id: str
    title: str | None
    writer_label: str | None
    created_at: AwareDatetime
    undoable: bool


class AgentNoteWrites(BaseModel):
    writes: list[AgentNoteWriteResponse]
    checked_at: AwareDatetime


class RewindRequest(BaseModel):
    workspace: str | None = Field(default=None, max_length=1024)


class RetentionRequest(BaseModel):
    workspace: str | None = Field(default=None, max_length=1024)


class RetentionResponse(BaseModel):
    pruned_versions: int
    pruned_op_records: int
    purged_trash: int
    freed_bytes: int
    remaining_bytes: int | None


def _require_owned(workspace: str, username: str) -> None:
    if not workspace_owned_by(workspace, username):
        raise HTTPException(status_code=404, detail="Workspace not found")


@router.get("", response_model=list[CheckpointResponse])
def list_checkpoints(
    workspace: str = Query(..., min_length=1, max_length=1024),
    limit: int = Query(default=100, ge=1, le=500),
    current_user: CurrentUser = Depends(get_current_user),
) -> list[CheckpointResponse]:
    """List write checkpoints of one owned workspace, newest first."""
    result: CheckpointList = execute_operation(
        "checkpoint.list", {"workspace": workspace, "limit": limit}, OperationCaller.session(current_user)
    )
    return result.checkpoints


@router.get("/agent-note-writes")
def list_agent_note_writes(
    since: Annotated[AwareDatetime, BeforeValidator(datetime.fromisoformat)] | None = Query(default=None),
    current_user: CurrentUser = Depends(get_current_user),
) -> AgentNoteWrites:
    checked_at = datetime.now(UTC)
    result = AgentNoteWrites(writes=[], checked_at=checked_at)
    if since is None:
        return result

    # A write receives its timestamp before its transaction commits.
    cutoff = max(since, checked_at - timedelta(days=1)) - timedelta(minutes=2)
    username = current_user.username
    store = get_artifact_store()
    writes = store.list_agent_note_writes(username, cutoff)
    if not writes:
        return result

    labels = personal_token_labels(current_user.clerk_user_id)
    for write in writes:
        owner = workspace_owner_task(write.workspace)
        if owner is None or owner[0] != username or not is_task_folder_name(owner[1]):
            continue
        result.writes.append(
            AgentNoteWriteResponse(
                group_id=write.group_id,
                task_id=owner[1],
                title=None,
                writer_label=labels.get(write.writer_id),
                created_at=write.created_at.replace(tzinfo=UTC),
                undoable=agent_note_write_undoable(store, write),
            )
        )
    try:
        from app.notes.share_helpers import find_note_titles

        titles = find_note_titles(username, (item.task_id for item in result.writes))
    except Exception:
        logger.warning("Could not read agent note write titles", exc_info=True)
    else:
        for item in result.writes:
            item.title = titles.get(item.task_id)
    return result


@router.post("/{checkpoint_id}/rewind", response_model=RewindResponse)
def rewind(
    checkpoint_id: str,
    request: RewindRequest | None = None,
    current_user: CurrentUser = Depends(get_current_user),
) -> RewindResponse:
    """Restore the artifacts touched by a checkpoint group to the recorded versions."""
    return execute_operation(
        "checkpoint.rewind",
        {"checkpoint_id": checkpoint_id, "workspace": request.workspace if request is not None else None},
        OperationCaller.session(current_user),
    )


@router.post("/groups/{group_id}/undo", response_model=UndoResponse)
def undo_checkpoint_group(
    group_id: str,
    request: RewindRequest | None = None,
    current_user: CurrentUser = Depends(get_current_user),
) -> UndoResponse:
    """Undo every artifact touched by this write group back to its pre-group version."""
    store = get_artifact_store()
    records = store.list_checkpoints_by_group(group_id)
    owned = [record for record in records if workspace_owned_by(record.workspace, current_user.username)]
    if not owned:
        raise HTTPException(status_code=404, detail="Checkpoint group not found")
    workspace = owned[0].workspace
    requested = request.workspace if request is not None else None
    if requested is not None and requested != workspace:
        raise HTTPException(status_code=404, detail="Checkpoint group not found")
    try:
        result = undo_group(
            group_id,
            workspace=workspace,
            writer_type="user",
            writer_id=current_user.username,
        )
    except NamedLockTimeout:
        raise HTTPException(
            status_code=503,
            detail="Another operation is in progress for this artifact; retry shortly",
            headers={"Retry-After": "1"},
        ) from None
    except CheckpointNotFound:
        raise HTTPException(status_code=404, detail="Checkpoint group not found") from None
    except CheckpointUnavailable as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from None
    except CheckpointUnsupported as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from None
    return UndoResponse.model_validate(result, from_attributes=True)


@router.post("/retention/run", response_model=RetentionResponse)
def run_retention_now(
    request: RetentionRequest | None = None,
    current_user: CurrentUser = Depends(get_current_user),
) -> RetentionResponse:
    """Apply the seven-day and quota retention limits to the caller's own data."""
    workspace = request.workspace if request is not None else None
    try:
        if workspace is not None:
            _require_owned(workspace, current_user.username)
            outcome = run_retention(
                username=current_user.username,
                quota_bytes=get_storage_quota_bytes(current_user.clerk_user_id),
                workspace=workspace,
            )
        else:
            outcome = run_retention(
                username=current_user.username,
                clerk_user_id=current_user.clerk_user_id,
            )
    except RetentionForbidden as exc:
        raise HTTPException(status_code=403, detail=str(exc)) from None
    return RetentionResponse(
        pruned_versions=outcome.pruned_versions,
        pruned_op_records=outcome.pruned_op_records,
        purged_trash=outcome.purged_trash,
        freed_bytes=outcome.freed_bytes,
        remaining_bytes=outcome.remaining_bytes,
    )
