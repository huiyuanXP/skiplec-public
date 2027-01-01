"""Issue and authenticate MCP credentials."""

import hashlib
import secrets
from collections.abc import Collection
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from uuid import uuid4

from app.agent_sessions import store as turn_store
from app.auth.account_store import deletion_due
from app.auth.dependencies import MCP_TOKEN_PREFIX, CurrentUser, current_user_for_id
from app.document_parsing.task_service import ACTIVE_STATUSES, _execution_run_id, task_manager
from app.kernel import plugin_registry
from app.kernel.operations import OperationCaller, operation_scopes
from app.kernel.retention import workspace_owned_by
from app.persistence import access_tokens as store
from app.persistence.access_tokens import AccessToken, AccessTokenStoreError, WriteTier

SESSION_SCOPES = frozenset({"sources:read"})
RUN_SCOPES = frozenset(
    {
        "artifacts:read",
        "artifacts:write",
        "checkpoints:read",
        "jobs:read",
        "notes:read",
        "sources:read",
        "progress:read",
    }
)


@dataclass(frozen=True, slots=True)
class CreatedToken:
    token: str = field(repr=False)
    record: AccessToken


def _digest(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def _issue(record: AccessToken) -> CreatedToken:
    token = MCP_TOKEN_PREFIX + secrets.token_urlsafe(32)
    store.insert(record, _digest(token))
    return CreatedToken(token, record)


def _validate_permissions(scopes: Collection[str] | None, write_tier: WriteTier) -> None:
    if write_tier not in ("read", "propose", "auto"):
        raise ValueError("Invalid write tier")
    if scopes is not None and not set(scopes) <= operation_scopes():
        raise ValueError("Unknown operation scope")


def create_personal_token(
    user: CurrentUser,
    *,
    name: str,
    write_tier: WriteTier,
    scopes: list[str] | None = None,
    expires_in_days: int | None = None,
) -> CreatedToken:
    name = name.strip()
    if not 1 <= len(name) <= 120:
        raise ValueError("Token name must be 1–120 characters")
    _validate_permissions(scopes, write_tier)
    if expires_in_days is not None and not 1 <= expires_in_days <= 3650:
        raise ValueError("Token lifetime must be 1–3650 days")
    now = datetime.now(UTC).replace(tzinfo=None)
    return _issue(
        AccessToken(
            id=uuid4().hex,
            clerk_user_id=user.clerk_user_id,
            kind="personal",
            name=name,
            scopes=["*"] if scopes is None else list(dict.fromkeys(scopes)),
            write_tier=write_tier,
            created_at=now,
            expires_at=now + timedelta(days=expires_in_days) if expires_in_days else None,
        )
    )


def _active_execution_id(user: CurrentUser, run_id: str) -> str | None:
    if not 1 <= len(run_id) <= 64:
        return None
    try:
        task = task_manager.get_task(run_id, strict=True)
    except Exception as exc:
        raise AccessTokenStoreError("Run lookup failed") from exc
    if task is None or task.clerk_user_id != user.clerk_user_id or task.status not in ACTIVE_STATUSES:
        return None
    execution_id = _execution_run_id(task.result)
    return execution_id if execution_id and len(execution_id) <= 64 else None


def _owned_workspace(user: CurrentUser, workspace: str) -> bool:
    parts = workspace.replace("\\", "/").split("/")
    return (
        len(workspace) <= 1024
        and "\x00" not in workspace
        and ".." not in parts
        and workspace_owned_by(workspace, user.username)
    )


def issue_run_token(user: CurrentUser, *, workspace: str, run_id: str, ttl: timedelta) -> CreatedToken:
    if not timedelta(0) < ttl <= timedelta(days=1):
        raise ValueError("Run token lifetime must be positive and at most 24 hours")
    if not _owned_workspace(user, workspace):
        raise ValueError("Invalid run workspace")
    execution_id = _active_execution_id(user, run_id)
    if not execution_id:
        raise ValueError("An active run owned by the user is required")
    now = datetime.now(UTC).replace(tzinfo=None)
    return _issue(
        AccessToken(
            id=uuid4().hex,
            clerk_user_id=user.clerk_user_id,
            kind="run",
            name=f"run:{run_id}",
            scopes=sorted(RUN_SCOPES),
            write_tier="auto",
            workspace=workspace,
            run_id=run_id,
            execution_id=execution_id,
            created_at=now,
            expires_at=now + ttl,
        )
    )


def valid_session_workspaces(user: CurrentUser, workspaces: Collection[str], *, plugin: bool) -> bool:
    return (
        (plugin or bool(workspaces)) and len(workspaces) <= 200 and all(_owned_workspace(user, ws) for ws in workspaces)
    )


def issue_session_token(
    user: CurrentUser,
    *,
    turn_id: str,
    workspaces: Collection[str],
    ttl: timedelta,
    scopes: Collection[str] = SESSION_SCOPES,
    write_tier: WriteTier = "read",
) -> CreatedToken:
    if not 1 <= len(turn_id) <= 64:
        raise ValueError("Invalid turn ID")
    if ttl <= timedelta(0):
        raise ValueError("Session token lifetime must be positive")
    selected = list(dict.fromkeys(workspaces))
    turn = turn_store.get(turn_id, user.clerk_user_id) if not selected else None
    if not valid_session_workspaces(user, selected, plugin=turn is not None and turn.kind == "plugin"):
        raise ValueError("Invalid session workspaces")
    _validate_permissions(scopes, write_tier)
    now = datetime.now(UTC).replace(tzinfo=None)
    return _issue(
        AccessToken(
            id=uuid4().hex,
            clerk_user_id=user.clerk_user_id,
            kind="session",
            name=f"session:{turn_id}",
            scopes=sorted(set(scopes)),
            write_tier=write_tier,
            workspaces=selected,
            run_id=turn_id,
            created_at=now,
            expires_at=now + ttl,
        )
    )


def end_session_token(token_id: str) -> None:
    store.end_session_token(token_id)


def purge_session_tokens() -> None:
    store.purge_session_tokens()


def verify(token: str) -> OperationCaller | None:
    if not token.startswith(MCP_TOKEN_PREFIX):
        return None
    record = store.get_by_hash(_digest(token))
    now = datetime.now(UTC).replace(tzinfo=None)
    if record is None or record.revoked_at or (record.expires_at and record.expires_at <= now):
        return None

    try:
        user = current_user_for_id(record.clerk_user_id)
    except Exception as exc:
        raise AccessTokenStoreError("Account lookup failed") from exc
    if user is None or deletion_due(user.deletion_purge_after):
        return None

    scopes = frozenset(record.scopes)
    if record.kind == "run":
        if not record.run_id or not record.workspace or not _owned_workspace(user, record.workspace):
            return None
        if not record.execution_id or _active_execution_id(user, record.run_id) != record.execution_id:
            return None
        caller = OperationCaller(
            user=user,
            scopes=scopes & RUN_SCOPES,
            writer_type="run",
            writer_id=record.run_id,
            run_id=record.run_id,
            workspaces=frozenset({record.workspace}),
            staged_only=True,
            token_id=record.id,
            write_tier=record.write_tier,
            writer_label=record.name,
        )
    else:
        workspaces = None
        writer_id = f"token:{record.id}"
        plugin_id = None
        if record.kind == "session":
            if not record.run_id or not record.expires_at or record.workspaces is None:
                return None
            try:
                turn = turn_store.get(record.run_id, user.clerk_user_id)
            except Exception as exc:
                raise AccessTokenStoreError("Turn lookup failed") from exc
            if turn is None or not (turn.active or turn.lost):
                return None
            if turn.kind == "plugin":
                plugin_id = turn.request.get("plugin_id")
                if not plugin_id or not plugin_registry.enabled(user.clerk_user_id, plugin_id):
                    return None
            if not valid_session_workspaces(user, record.workspaces, plugin=turn.kind == "plugin"):
                return None
            workspaces = frozenset(record.workspaces)
            writer_id = f"session:{turn.id}"
        caller = OperationCaller(
            user=user,
            scopes=scopes,
            writer_type="user",
            writer_id=writer_id,
            plugin_id=plugin_id,
            workspaces=workspaces,
            token_id=record.id,
            write_tier=record.write_tier,
            writer_label=record.name,
        )
    store.touch(record.id, now)
    return caller
