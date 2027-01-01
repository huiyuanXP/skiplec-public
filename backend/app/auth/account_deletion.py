"""Self-service account deletion: seven-day grace period, cancellation and hard purge.

Requesting deletion starts the same seven-day window as the note trash, immediately revokes the
account's data access by bumping its session version and deactivating share links, and schedules a
hard purge. The purge shares its storage and database removal body with the admin delete route so
both paths keep the same tenant boundary and cleanup steps.
"""

from __future__ import annotations

import os
import shutil
import threading
import time
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from decimal import Decimal

from sqlmodel import Session

from app.auth import runtime as auth_runtime
from app.auth.account_data_scope import local_storage_roots, object_storage_prefixes
from app.auth.account_store import (
    Account,
    AccountNotFoundError,
    AccountStore,
    SqlAlchemyAccountStore,
)
from app.auth.dependencies import CurrentUser
from app.core.config import settings
from app.core.db import engine
from app.kernel import plugin_events
from app.kernel.retention import RETENTION_DAYS
from app.persistence.locking import named_lock
from app.shared.logger import get_logger
from app.shared.path_helper import get_data_dir
from app.shared.storage_utils import use_object_storage
from app.shared.user_paths import validate_username

logger = get_logger(__name__)

DELETION_GRACE_DAYS = RETENTION_DAYS
LOCAL_ISSUER = "local"
_LIFECYCLE_LOCKS: dict[str, threading.Lock] = {}
_LIFECYCLE_LOCKS_GUARD = threading.Lock()


class DeletionConfirmationError(ValueError):
    """The confirmation value did not match the account's email or username."""


class DeletionExpiredError(ValueError):
    """The account's deletion grace period has already ended."""


@dataclass(frozen=True, slots=True)
class DeletionPurgeOutcome:
    purged: int = 0
    failed: int = 0


def _utc_now() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def lifecycle_issuer() -> str:
    """The issuer key under which this runtime stores accounts."""
    if settings.is_local_mode:
        return LOCAL_ISSUER
    return settings.CLERK_ISSUER


def get_lifecycle_store() -> AccountStore:
    """The account store for the active runtime, including the single-user local edition."""
    if settings.is_local_mode:
        return SqlAlchemyAccountStore(
            lambda: Session(engine),
            configured_issuer=LOCAL_ISSUER,
            initial_token_balance=Decimal(str(settings.LOCAL_USER_TOKEN_BALANCE or 0)),
        )
    return auth_runtime.get_account_store()


@contextmanager
def account_lifecycle_lock(issuer: str, username: str) -> Iterator[None]:
    """Serialize schedule, cancel and purge for one account across API and cleanup processes."""
    key = f"{issuer}:{username}"
    use_named_lock = (
        settings.PERSISTENCE_BACKEND.strip().lower() == "data_api"
        and bool(os.getenv("DATABASE_CLUSTER_ARN"))
    ) or getattr(getattr(engine, "dialect", None), "name", "") == "postgresql"
    if use_named_lock:
        with named_lock(f"account-lifecycle:{key}"):
            yield
        return
    with _LIFECYCLE_LOCKS_GUARD:
        lock = _LIFECYCLE_LOCKS.setdefault(key, threading.Lock())
    with lock:
        yield


def _confirmation_matches(account: Account, confirmation: str) -> bool:
    candidates = {
        account.verified_email_normalized.strip().casefold(),
        account.storage_owner_key.strip().casefold(),
    }
    candidates.discard("")
    return bool(confirmation.strip()) and confirmation.strip().casefold() in candidates


def deletion_status(account: Account, *, now: datetime | None = None) -> dict[str, object]:
    """The public deletion schedule shape and the whole days remaining in the grace period."""
    current = now or _utc_now()
    requested_at = account.deletion_requested_at
    purge_after = account.deletion_purge_after
    scheduled = requested_at is not None and purge_after is not None
    days_left: int | None = None
    if scheduled and purge_after is not None:
        days_left = max(0, -(-int((purge_after - current).total_seconds()) // 86400))
    return {
        "scheduled": scheduled,
        "requested_at": requested_at.isoformat() + "Z" if requested_at is not None else None,
        "purge_after": purge_after.isoformat() + "Z" if purge_after is not None else None,
        "days_left": days_left,
    }


def schedule_deletion(
    current_user: CurrentUser,
    confirmation: str,
    *,
    store: AccountStore | None = None,
    now: datetime | None = None,
) -> Account:
    """Start the grace period after matching the account's email (or username when no email)."""
    selected = store or get_lifecycle_store()
    issuer = lifecycle_issuer()
    account = selected.get(issuer, current_user.clerk_user_id)
    if account is None:
        raise AccountNotFoundError("User Account was not found")
    with account_lifecycle_lock(issuer, account.storage_owner_key):
        account = selected.get(issuer, current_user.clerk_user_id)
        if account is None:
            raise AccountNotFoundError("User Account was not found")
        if not _confirmation_matches(account, confirmation):
            raise DeletionConfirmationError("Confirmation does not match this account")
        selected.check_deletion_allowed(issuer, account.storage_owner_key)
        if account.deletion_requested_at is not None and account.deletion_purge_after is not None:
            return account
        current = now or _utc_now()
        updated = selected.schedule_deletion(
            issuer,
            account.subject,
            requested_at=current,
            purge_after=current + timedelta(days=DELETION_GRACE_DAYS),
        )
    if updated is None:
        raise AccountNotFoundError("User Account was not found")
    return updated


def cancel_deletion(
    current_user: CurrentUser,
    *,
    store: AccountStore | None = None,
) -> Account:
    """Cancel a pending deletion during the grace period; sessions issued earlier stay revoked."""
    selected = store or get_lifecycle_store()
    issuer = lifecycle_issuer()
    account = selected.get(issuer, current_user.clerk_user_id)
    if account is None:
        raise AccountNotFoundError("User Account was not found")
    with account_lifecycle_lock(issuer, account.storage_owner_key):
        account = selected.get(issuer, current_user.clerk_user_id)
        if account is None:
            raise AccountNotFoundError("User Account was not found")
        if account.deletion_due():
            raise DeletionExpiredError("Account deletion grace period has ended")
        updated = selected.cancel_deletion(issuer, account.subject)
    if updated is None:
        raise AccountNotFoundError("User Account was not found")
    return updated


def _purge_local_dirs(username: str) -> None:
    data_root = get_data_dir()
    for path, _legacy in local_storage_roots(data_root, username):
        if os.path.isdir(path):
            shutil.rmtree(path)


def _purge_object_storage(username: str) -> None:
    from app.shared.s3_service import S3Service

    storage = S3Service()
    keys: set[str] = set()
    for prefix in object_storage_prefixes(username):
        for obj in storage.list_files_strict(prefix=prefix):
            key = obj.get("name")
            if key:
                keys.add(key)
    for key in sorted(keys):
        if not storage.delete_file(key, missing_ok=True):
            raise RuntimeError("Failed to delete an account storage object")


def purge_user_storage(username: str) -> None:
    """Remove the user's local directories and object-storage namespace; raise on failure."""
    validated = validate_username(username)
    if use_object_storage():
        _purge_object_storage(validated)
    _purge_local_dirs(validated)


def delete_clerk_identity(account: Account) -> None:
    """Delete the Clerk identity for a purged hosted account; local accounts skip this."""
    if account.issuer == LOCAL_ISSUER or settings.is_local_mode:
        return
    try:
        deleter = auth_runtime.get_clerk_identity_deleter()
        deleter.delete_user(account.subject)
    except Exception:
        logger.error(
            "Clerk identity deletion failed; the account remains scheduled for the next run",
            exc_info=True,
            extra={
                "event_domain": "account",
                "event_action": "identity_delete",
                "event_outcome": "failure",
                "fields": {"issuer": account.issuer, "subject": account.subject},
            },
        )
        raise


def purge_account(
    username: str,
    *,
    issuer: str | None = None,
    store: AccountStore | None = None,
    require_due: bool = False,
) -> bool:
    """Hard-delete one account's storage, database rows and search projection.

    Shared by the admin delete route and the scheduled purge. Returns False when no account owns
    the storage key, or when ``require_due`` is set and the account is no longer past its deletion
    deadline. Raises ``AccountDeletionBlockedError`` before touching storage when the account
    holds a legacy recovery claim, and raises when storage or Clerk identity cleanup fails so a
    scheduled retry finds the account again.
    """
    from app.notes import search_index
    from app.notes.trash_store import _transaction

    selected = store or get_lifecycle_store()
    effective_issuer = issuer or lifecycle_issuer()
    with account_lifecycle_lock(effective_issuer, username):
        account = selected.get_by_storage_owner_key(effective_issuer, username)
        if account is None:
            return False
        if require_due and not account.deletion_due():
            return False
        if not selected.check_deletion_allowed(effective_issuer, username):
            return False
        if selected.begin_deletion_purge(effective_issuer, account.subject, now=_utc_now()) is None:
            return False
        # Clear derived note text first so a projection failure leaves the account retryable.
        search_index.delete_user(username)

    # Storage listing/deletion and external identity calls run outside the lifecycle lock.
    purge_user_storage(username)
    delete_clerk_identity(account)

    with account_lifecycle_lock(effective_issuer, username):
        current = selected.get_by_storage_owner_key(effective_issuer, username)
        if current is None:
            return False
        if require_due and not current.deletion_due():
            return False
        if not selected.check_deletion_allowed(effective_issuer, username):
            return False
        # The account store commits separately. Once the account is gone a retry cannot find it.
        if plugin_events.subscribers("account.purged"):
            with _transaction(independent=True) as tx:
                plugin_events.publish(
                    tx, current.subject, "account.purged", {"user_id": current.subject, "username": username}
                )
        if not selected.delete_by_storage_owner_key(effective_issuer, username):
            return False
        # Drop rows a concurrent note write re-inserted while the account was deleted.
        try:
            search_index.delete_user(username)
        except Exception:
            logger.warning("Retrying search projection cleanup after account purge", exc_info=True)
            search_index.delete_user(username)
        return True


def purge_due_deletions(
    *,
    now: datetime | None = None,
    deadline: float | None = None,
    store: AccountStore | None = None,
) -> DeletionPurgeOutcome:
    """Hard-delete every account whose seven-day grace period has elapsed."""
    selected = store or get_lifecycle_store()
    current = now or _utc_now()
    purged = 0
    failed = 0
    for account in selected.list_due_deletions(current):
        if deadline is not None and time.monotonic() >= deadline:
            logger.warning(
                "Account deletion purge stopped at its time budget after %d purged, %d failed",
                purged,
                failed,
                extra={"event_domain": "account", "event_action": "purge", "event_outcome": "time_budget"},
            )
            break
        try:
            if purge_account(
                account.storage_owner_key,
                issuer=account.issuer,
                store=selected,
                require_due=True,
            ):
                purged += 1
        except Exception:
            failed += 1
            logger.exception(
                "Account deletion purge failed; the account remains scheduled for the next run",
                extra={
                    "event_domain": "account",
                    "event_action": "purge",
                    "event_outcome": "failure",
                    "fields": {"username": account.storage_owner_key},
                },
            )
    return DeletionPurgeOutcome(purged=purged, failed=failed)
