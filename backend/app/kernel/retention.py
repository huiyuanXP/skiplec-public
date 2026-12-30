"""One retention policy for every rolling cleanup.

Non-head artifact versions, earlier explanations and the trash share the same two limits: seven days, and
the account's storage quota. Whichever arrives first cleans, oldest items first. A
replaced or retired version ages from the moment it stopped being the head, a staged or
rejected one from its creation. Heads and their recovery targets survive both limits.
An OpRecord lives as long as the version it wrote; one without a version row expires
seven days after its creation. Lineage references to a removed version stay in place
and are marked ``cleaned``.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, datetime, timedelta

from app.kernel.artifacts import Artifact, get_artifact_store, protected_version_ids
from app.kernel.history_usage import HistoryUsage, measure_history
from app.kernel.proposals import has_proposals
from app.kernel.proposals import purge_expired as purge_expired_proposals
from app.kernel.storage_quota import get_storage_quota_bytes
from app.shared.logger import get_logger

logger = get_logger(__name__)

RETENTION_DAYS = 7
RETENTION_WINDOW = timedelta(days=RETENTION_DAYS)


class RetentionForbidden(PermissionError):
    """The caller tried to clean a workspace owned by another account."""


@dataclass(frozen=True)
class RetentionOutcome:
    pruned_versions: int = 0
    pruned_op_records: int = 0
    purged_trash: int = 0
    freed_bytes: int = 0
    remaining_bytes: int | None = None


def workspace_owned_by(workspace: str, username: str) -> bool:
    root = f"users/{username}"
    normalized = workspace.replace("\\", "/")
    return normalized == root or normalized.startswith(root + "/")


def _naive_utc(value: datetime | None) -> datetime:
    current = value or datetime.now(UTC)
    if current.tzinfo is not None:
        return current.astimezone(UTC).replace(tzinfo=None)
    return current


def _retained_since(artifact: Artifact) -> datetime:
    """When the retention period of a non-head version started."""
    return _naive_utc(artifact.updated_at if artifact.status == "superseded" else artifact.created_at)


def run_retention(
    *,
    username: str,
    clerk_user_id: str | None = None,
    quota_bytes: int | None = None,
    now: datetime | None = None,
    workspace: str | None = None,
    purge_trash_age: bool = True,
) -> RetentionOutcome:
    """Apply age and history limits to one account or one owned workspace.

    A workspace limits artifact versions. A supplied clerk_user_id includes account trash.
    """
    from app.learning.explanations import EarlierExplanation, PointExplanations
    from app.notes import trash
    from app.notes.trash_store import TrashedItem

    if workspace is not None and not workspace_owned_by(workspace, username):
        raise RetentionForbidden(f"Workspace {workspace!r} does not belong to {username!r}")
    current = _naive_utc(now)
    cutoff = current - RETENTION_WINDOW
    store = get_artifact_store()
    workspaces = [workspace] if workspace is not None else store.list_workspaces_for_owner(username)

    pruned_versions = 0
    pruned_op_records = 0
    purged_trash = 0
    freed_bytes = 0

    explanations = PointExplanations(username)
    owner = clerk_user_id if workspace is None else None
    quota_paused = False
    if workspace is None:
        freed_bytes += purge_expired_proposals(username, cutoff)
        if owner is None:
            from app.document_parsing.helpers import get_user_id_by_username

            owner = get_user_id_by_username(username)
        if owner is not None:
            history, list_complete = explanations.list_earlier(owner)
            expired = [entry for entry in history if _naive_utc(entry.replaced_at) <= cutoff]
            deleted, freed, prune_complete = explanations.prune_earlier(owner, expired)
            quota_paused = not (list_complete and prune_complete)
            pruned_versions += deleted
            freed_bytes += freed

    # Read records first so a concurrent write cannot appear orphaned.
    records = store.list_op_records(workspaces)
    artifacts = store.list_artifacts(workspaces)
    version_ids = {row.id for row in artifacts}
    pruned_op_records += store.delete_op_records(
        [row.id for row in records if row.artifact_id not in version_ids and _naive_utc(row.created_at) <= cutoff]
    )
    protected = protected_version_ids(artifacts, store.list_head_artifact_ids(workspaces))
    expired_versions: dict[str, list[Artifact]] = {}
    for row in artifacts:
        if row.id not in protected and _retained_since(row) <= cutoff:
            expired_versions.setdefault(row.workspace, []).append(row)
    for target, versions in expired_versions.items():
        result = store.prune_versions(target, versions)
        pruned_versions += len(result.artifact_ids)
        pruned_op_records += result.op_records
        freed_bytes += result.freed_bytes
    if clerk_user_id is not None and purge_trash_age:
        purged_trash += trash.purge_expired(clerk_user_id=clerk_user_id).purged

    def measure() -> tuple[HistoryUsage | None, list[Artifact | EarlierExplanation | TrashedItem]]:
        try:
            return measure_history(username, workspace, clerk_user_id, owner)
        except Exception:
            logger.exception("Could not measure history for %s", username)
            return None, []

    def order(item: Artifact | EarlierExplanation | TrashedItem) -> tuple[datetime, str]:
        if isinstance(item, Artifact):
            return _retained_since(item), "version"
        if isinstance(item, EarlierExplanation):
            return _naive_utc(item.replaced_at), "explanation"
        return current - timedelta(seconds=item.age_seconds), "trash"

    if quota_bytes is None and clerk_user_id is not None:
        quota_bytes = get_storage_quota_bytes(clerk_user_id)
    usage, candidates = measure()

    def remeasure(before: int) -> bool:
        nonlocal usage, freed_bytes
        usage, _ = measure()
        if usage is None:
            return False
        freed_bytes += max(0, before - usage.bytes)
        return True

    if usage is not None and quota_bytes is not None and usage.bytes > quota_bytes and not quota_paused:
        for candidate in sorted(candidates, key=order):
            if usage.bytes <= quota_bytes:
                break
            before = usage.bytes
            if isinstance(candidate, Artifact):
                result = store.prune_versions(candidate.workspace, [candidate])
                pruned_versions += len(result.artifact_ids)
                pruned_op_records += result.op_records
                if result.released:
                    freed_bytes += result.freed_bytes
                    for artifact_id in result.artifact_ids:
                        usage.drop(artifact_id, released=result.freed_bytes)
                    continue
            elif isinstance(candidate, EarlierExplanation):
                assert owner is not None
                deleted, freed, complete = explanations.prune_earlier(owner, [candidate])
                if not complete:
                    quota_paused = True
                    break
                if deleted:
                    pruned_versions += deleted
                    freed_bytes += freed
                    usage.drop(candidate.id, released=freed)
                continue
            else:
                assert clerk_user_id is not None
                try:
                    if trash.purge_one(clerk_user_id, username, candidate.kind, candidate.id):
                        purged_trash += 1
                except Exception:
                    logger.exception("Could not purge %s/%s for %s", candidate.kind, candidate.id, username)
                    usage = None
                    break
            if not remeasure(before):
                break
    remaining = usage.bytes if usage is not None else None
    if quota_paused:
        logger.warning("Paused quota cleanup for %s because explanation history is incomplete", username)
    logger.info(
        "Retention finished",
        extra={
            "event_domain": "retention",
            "event_action": "run",
            "event_outcome": "partial" if remaining is None or quota_paused else "success",
            "fields": {
                "username": username,
                "workspace": workspace or "",
                "pruned_versions": pruned_versions,
                "pruned_op_records": pruned_op_records,
                "purged_trash": purged_trash,
                "freed_bytes": freed_bytes,
                "remaining_bytes": remaining,
            },
        },
    )
    return RetentionOutcome(
        pruned_versions=pruned_versions,
        pruned_op_records=pruned_op_records,
        purged_trash=purged_trash,
        freed_bytes=freed_bytes,
        remaining_bytes=remaining,
    )


def run_retention_for_all_users(
    *,
    now: datetime | None = None,
    deadline: float | None = None,
    purge_trash_age: bool = True,
) -> int:
    """Apply retention to every account with storage; returns how many accounts ran."""
    import time

    from app.core.config import settings
    from app.learning.explanations import PointExplanations

    accounts: list[tuple[str, str]] = []
    if settings.PERSISTENCE_BACKEND.strip().lower() == "data_api":
        from app.persistence import task_jobs

        with task_jobs._database().transaction() as transaction:
            rows = transaction.query(
                "SELECT CAST(clerk_subject AS TEXT) AS clerk_subject, "
                "CAST(storage_owner_key AS TEXT) AS storage_owner_key FROM users"
            )
        accounts.extend(
            (str(row["storage_owner_key"]), str(row["clerk_subject"])) for row in rows
        )
    else:
        from sqlmodel import Session, select

        from app.core.db import engine
        from app.core.db_models import AuthUser

        with Session(engine) as session:
            for row in session.exec(select(AuthUser)).all():
                accounts.append((row.username, row.clerk_user_id))
    store = get_artifact_store()
    count = 0
    for username, clerk_user_id in sorted(accounts):
        if deadline is not None and time.monotonic() >= deadline:
            break
        if (
            not store.list_workspaces_for_owner(username)
            and not has_proposals(username)
            and not PointExplanations(username).has_files()
        ):
            continue
        run_retention(
            username=username,
            clerk_user_id=clerk_user_id,
            now=now,
            purge_trash_age=purge_trash_age,
        )
        count += 1
    return count
