"""Account persistence seam shared by Railway and AWS runtimes."""

from __future__ import annotations

import json
from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime, timezone
from decimal import Decimal
from typing import Any, Protocol, cast
from uuid import uuid4

from sqlalchemy import delete, text, update
from sqlalchemy.engine import CursorResult
from sqlalchemy.exc import IntegrityError
from sqlmodel import Session, col, select

from app.auth.account_data_scope import (
    DATA_API_ACCOUNT_DELETION_STATEMENTS,
    SQLALCHEMY_ACCOUNT_DELETION_STATEMENTS,
    deletion_statements,
)
from app.core.db_models import AccountExport, AuthUser, TokenTransaction
from app.persistence.data_api import DataApiDatabase


def _utc_now() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def deletion_due(purge_after: datetime | None, *, now: datetime | None = None) -> bool:
    """True once an account's deletion grace period has elapsed."""
    if purge_after is None:
        return False
    return purge_after <= (now or _utc_now())


def _require_identity_part(value: str, label: str) -> str:
    if not value or value != value.strip():
        raise ValueError(f"Clerk {label} must be non-empty and canonical")
    return value


def _normalize_verified_email(value: str) -> str:
    normalized = value.strip().lower()
    if not normalized:
        raise ValueError("Verified primary email must be non-empty")
    return normalized


def _require_storage_owner_key(value: str) -> str:
    if not value or value != value.strip():
        raise ValueError("Storage owner key must be non-empty and canonical")
    return value


def _display_name(value: str) -> str:
    normalized = value.strip()
    if not 1 <= len(normalized) <= 64:
        raise ValueError("Display name must be 1-64 characters")
    return normalized


def _storage_owner_key() -> str:
    return f"acct_{uuid4().hex[:27]}"


def _signup_grant_key(account_id: str) -> str:
    return f"signup:{account_id}"


class AccountStoreError(RuntimeError):
    """Account persistence could not satisfy its domain contract."""


class AccountNotFoundError(AccountStoreError):
    """No User Account exists for the verified Clerk identity."""


class AccountSetupConflictError(AccountStoreError):
    """First-login setup was already completed with a different value."""


class AccountSetupRequiredError(AccountStoreError):
    """A display-name update was attempted before first-login setup."""


class AccountIssuerMismatchError(AccountStoreError):
    """The identity belongs to a different Clerk instance."""


class AccountDeletionBlockedError(AccountStoreError):
    """The account holds a legacy recovery claim that deletion must preserve."""


@dataclass(frozen=True, slots=True, init=False)
class VerifiedClerkIdentity:
    """Identity facts produced only after authoritative Clerk verification."""

    issuer: str
    subject: str
    verified_primary_email: str

    @classmethod
    def _from_authoritative_verifier(
        cls,
        *,
        issuer: str,
        subject: str,
        verified_primary_email: str,
    ) -> VerifiedClerkIdentity:
        identity = object.__new__(cls)
        object.__setattr__(identity, "issuer", _require_identity_part(issuer, "issuer"))
        object.__setattr__(identity, "subject", _require_identity_part(subject, "subject"))
        object.__setattr__(
            identity,
            "verified_primary_email",
            _normalize_verified_email(verified_primary_email),
        )
        return identity


@dataclass(frozen=True, slots=True)
class Account:
    id: str
    issuer: str
    subject: str
    verified_email_normalized: str
    storage_owner_key: str
    token_balance: Decimal
    role: str
    display_name: str | None
    setup_complete: bool
    deletion_requested_at: datetime | None = None
    deletion_purge_after: datetime | None = None
    session_version: int = 0

    def deletion_due(self, now: datetime | None = None) -> bool:
        return deletion_due(self.deletion_purge_after, now=now)


@dataclass(frozen=True, slots=True)
class AccountExportRecord:
    """One user's export archive metadata and its current one-time download token state."""

    id: str
    task_id: str
    clerk_user_id: str
    issuer: str
    username: str
    file_name: str
    size_bytes: int
    manifest_version: int
    counts: dict[str, int]
    created_at: datetime
    completed_at: datetime | None
    expires_at: datetime | None
    download_token_hash: str | None
    download_token_expires_at: datetime | None
    downloaded_at: datetime | None


class AccountStore(Protocol):
    def sync_verified(self, identity: VerifiedClerkIdentity) -> Account: ...

    def get(self, issuer: str, subject: str) -> Account | None: ...

    def get_by_storage_owner_key(
        self,
        issuer: str,
        storage_owner_key: str,
    ) -> Account | None: ...

    def complete_setup(self, issuer: str, subject: str, display_name: str) -> Account: ...

    def update_display_name(self, issuer: str, subject: str, display_name: str) -> Account: ...

    def delete_by_storage_owner_key(self, issuer: str, storage_owner_key: str) -> bool: ...

    def check_deletion_allowed(self, issuer: str, storage_owner_key: str) -> bool: ...

    def schedule_deletion(
        self,
        issuer: str,
        subject: str,
        *,
        requested_at: datetime,
        purge_after: datetime,
    ) -> Account | None: ...

    def begin_deletion_purge(
        self,
        issuer: str,
        subject: str,
        *,
        now: datetime,
    ) -> Account | None: ...

    def cancel_deletion(self, issuer: str, subject: str) -> Account | None: ...

    def list_due_deletions(self, now: datetime) -> list[Account]: ...

    def create_export(
        self,
        *,
        export_id: str,
        task_id: str,
        issuer: str,
        subject: str,
        username: str,
        file_name: str,
        size_bytes: int,
        manifest_version: int,
        counts: dict[str, int],
        created_at: datetime,
        completed_at: datetime,
        expires_at: datetime,
    ) -> AccountExportRecord: ...

    def get_export(self, export_id: str) -> AccountExportRecord | None: ...

    def list_expired_exports(self, now: datetime, *, limit: int = 200) -> list[AccountExportRecord]: ...

    def delete_export(self, export_id: str) -> bool: ...

    def set_export_download_token(
        self,
        export_id: str,
        *,
        token_hash: str,
        token_expires_at: datetime,
    ) -> bool: ...

    def consume_export_download_token(
        self,
        export_id: str,
        *,
        token_hash: str,
        now: datetime,
    ) -> AccountExportRecord | None: ...


# Rows keyed by the Clerk subject that each runtime removes together with the account.
_DELETE_OWNED_ROWS = deletion_statements()


class SqlAlchemyAccountStore:
    """Railway-compatible adapter over the existing auth and Token tables."""

    def __init__(
        self,
        session_factory: Callable[[], Session],
        *,
        configured_issuer: str,
        initial_token_balance: Decimal,
    ) -> None:
        self._session_factory = session_factory
        self._configured_issuer = _require_identity_part(configured_issuer, "issuer")
        self._initial_token_balance = Decimal(initial_token_balance)
        if self._initial_token_balance < 0:
            raise ValueError("Initial token balance cannot be negative")

    @staticmethod
    def _account(user: AuthUser, issuer: str, subject: str) -> Account:
        return Account(
            id=user.clerk_user_id,
            issuer=issuer,
            subject=subject,
            verified_email_normalized=user.email or "",
            storage_owner_key=user.username,
            token_balance=Decimal(str(user.token_balance)),
            role=user.role or "user",
            display_name=user.display_name,
            setup_complete=user.display_name is not None,
            deletion_requested_at=user.deletion_requested_at,
            deletion_purge_after=user.deletion_purge_after,
            session_version=int(user.session_version or 0),
        )

    @staticmethod
    def _export_record(row: AccountExport) -> AccountExportRecord:
        counts: dict[str, int] = {}
        if row.counts:
            try:
                loaded = json.loads(row.counts)
                if isinstance(loaded, dict):
                    counts = {str(key): int(value) for key, value in loaded.items()}
            except (TypeError, ValueError):
                counts = {}
        return AccountExportRecord(
            id=row.id,
            task_id=row.task_id,
            clerk_user_id=row.clerk_user_id,
            issuer=row.issuer,
            username=row.username,
            file_name=row.file_name,
            size_bytes=int(row.size_bytes or 0),
            manifest_version=int(row.manifest_version or 1),
            counts=counts,
            created_at=row.created_at,
            completed_at=row.completed_at,
            expires_at=row.expires_at,
            download_token_hash=row.download_token_hash,
            download_token_expires_at=row.download_token_expires_at,
            downloaded_at=row.downloaded_at,
        )

    def _identity_key(self, issuer: str, subject: str) -> str:
        issuer = _require_identity_part(issuer, "issuer")
        subject = _require_identity_part(subject, "subject")
        if issuer != self._configured_issuer:
            raise AccountIssuerMismatchError("Clerk issuer does not match this account store")
        return subject

    def sync_verified(self, identity: VerifiedClerkIdentity) -> Account:
        identity_key = self._identity_key(identity.issuer, identity.subject)
        now = _utc_now()
        with self._session_factory() as session:
            user = session.exec(
                select(AuthUser).where(AuthUser.clerk_user_id == identity_key)
            ).first()
            if user is not None:
                user.email = identity.verified_primary_email
                user.updated_at = now
                session.add(user)
                session.commit()
                session.refresh(user)
                return self._account(user, identity.issuer, identity.subject)

            user = AuthUser(
                clerk_user_id=identity_key,
                username=_storage_owner_key(),
                email=identity.verified_primary_email,
                token_balance=float(self._initial_token_balance),
                created_at=now,
                updated_at=now,
            )
            session.add(user)
            session.add(
                TokenTransaction(
                    clerk_user_id=identity_key,
                    amount=float(self._initial_token_balance),
                    transaction_type="signup",
                    description="Initial signup grant",
                    stripe_payment_id=_signup_grant_key(identity_key),
                    created_at=now,
                )
            )
            try:
                session.commit()
            except IntegrityError:
                session.rollback()
                user = session.exec(
                    select(AuthUser).where(AuthUser.clerk_user_id == identity_key)
                ).first()
                if user is None:
                    raise
                user.email = identity.verified_primary_email
                user.updated_at = now
                session.add(user)
                session.commit()
            session.refresh(user)
            return self._account(user, identity.issuer, identity.subject)

    def get(self, issuer: str, subject: str) -> Account | None:
        identity_key = self._identity_key(issuer, subject)
        with self._session_factory() as session:
            user = session.exec(
                select(AuthUser).where(AuthUser.clerk_user_id == identity_key)
            ).first()
            return self._account(user, issuer, subject) if user is not None else None

    def get_by_storage_owner_key(
        self,
        issuer: str,
        storage_owner_key: str,
    ) -> Account | None:
        issuer = _require_identity_part(issuer, "issuer")
        if issuer != self._configured_issuer:
            raise AccountIssuerMismatchError("Clerk issuer does not match this account store")
        owner_key = _require_storage_owner_key(storage_owner_key)
        with self._session_factory() as session:
            user = session.exec(select(AuthUser).where(AuthUser.username == owner_key)).first()
            return self._account(user, issuer, user.clerk_user_id) if user is not None else None

    def complete_setup(self, issuer: str, subject: str, display_name: str) -> Account:
        identity_key = self._identity_key(issuer, subject)
        normalized = _display_name(display_name)
        with self._session_factory() as session:
            result = cast(
                CursorResult[Any],
                session.execute(
                    text(
                        """
                        UPDATE auth_users
                        SET display_name = :display_name,
                            updated_at = :updated_at
                        WHERE clerk_user_id = :identity_key
                          AND display_name IS NULL
                        """
                    ),
                    {
                        "display_name": normalized,
                        "updated_at": _utc_now(),
                        "identity_key": identity_key,
                    },
                ),
            )
            if result.rowcount == 1:
                session.commit()
                user = session.exec(
                    select(AuthUser).where(AuthUser.clerk_user_id == identity_key)
                ).one()
                return self._account(user, issuer, subject)

            existing = session.exec(
                select(AuthUser).where(AuthUser.clerk_user_id == identity_key)
            ).first()
            if existing is None:
                raise AccountNotFoundError("User Account was not found")
            if existing.display_name != normalized:
                raise AccountSetupConflictError(
                    "User Account setup was already completed with another display name"
                )
            return self._account(existing, issuer, subject)

    def update_display_name(self, issuer: str, subject: str, display_name: str) -> Account:
        identity_key = self._identity_key(issuer, subject)
        normalized = _display_name(display_name)
        with self._session_factory() as session:
            result = cast(
                CursorResult[Any],
                session.execute(
                    text(
                        """
                        UPDATE auth_users
                        SET display_name = :display_name,
                            updated_at = :updated_at
                        WHERE clerk_user_id = :identity_key
                          AND display_name IS NOT NULL
                        """
                    ),
                    {
                        "display_name": normalized,
                        "updated_at": _utc_now(),
                        "identity_key": identity_key,
                    },
                ),
            )
            if result.rowcount != 1:
                user = session.exec(
                    select(AuthUser).where(AuthUser.clerk_user_id == identity_key)
                ).first()
                if user is None:
                    raise AccountNotFoundError("User Account was not found")
                raise AccountSetupRequiredError("User Account setup must be completed first")
            session.commit()
            user = session.exec(
                select(AuthUser).where(AuthUser.clerk_user_id == identity_key)
            ).one()
            return self._account(user, issuer, subject)

    def schedule_deletion(
        self,
        issuer: str,
        subject: str,
        *,
        requested_at: datetime,
        purge_after: datetime,
    ) -> Account | None:
        identity_key = self._identity_key(issuer, subject)
        with self._session_factory() as session:
            user = session.exec(
                select(AuthUser).where(AuthUser.clerk_user_id == identity_key)
            ).first()
            if user is None:
                return None
            if user.deletion_requested_at is None:
                user.deletion_requested_at = requested_at
                user.deletion_purge_after = purge_after
                user.session_version = int(user.session_version or 0) + 1
                user.updated_at = requested_at
                session.add(user)
            session.execute(
                text(
                    "UPDATE note_shares SET is_active = false, updated_at = :now "
                    "WHERE owner_clerk_user_id = :subject AND is_active = true"
                ),
                {"now": requested_at, "subject": identity_key},
            )
            session.commit()
            session.refresh(user)
            return self._account(user, issuer, subject)

    def begin_deletion_purge(
        self,
        issuer: str,
        subject: str,
        *,
        now: datetime,
    ) -> Account | None:
        identity_key = self._identity_key(issuer, subject)
        with self._session_factory() as session:
            user = session.exec(
                select(AuthUser).where(AuthUser.clerk_user_id == identity_key)
            ).first()
            if user is None:
                return None
            was_scheduled = user.deletion_requested_at is not None
            user.deletion_requested_at = user.deletion_requested_at or now
            user.deletion_purge_after = now
            if not was_scheduled:
                user.session_version = int(user.session_version or 0) + 1
            user.updated_at = now
            session.add(user)
            session.execute(
                text(
                    "UPDATE note_shares SET is_active = false, updated_at = :now "
                    "WHERE owner_clerk_user_id = :subject AND is_active = true"
                ),
                {"now": now, "subject": identity_key},
            )
            session.commit()
            session.refresh(user)
            return self._account(user, issuer, subject)

    def cancel_deletion(self, issuer: str, subject: str) -> Account | None:
        identity_key = self._identity_key(issuer, subject)
        with self._session_factory() as session:
            user = session.exec(
                select(AuthUser).where(AuthUser.clerk_user_id == identity_key)
            ).first()
            if user is None:
                return None
            if user.deletion_requested_at is not None or user.deletion_purge_after is not None:
                requested_at = user.deletion_requested_at
                now = _utc_now()
                user.deletion_requested_at = None
                user.deletion_purge_after = None
                user.updated_at = now
                session.add(user)
                if requested_at is not None:
                    session.execute(
                        text(
                            "UPDATE note_shares SET is_active = true, updated_at = :now "
                            "WHERE owner_clerk_user_id = :subject AND is_active = false "
                            "AND updated_at = :requested_at "
                            "AND (expires_at IS NULL OR expires_at > :now)"
                        ),
                        {"now": now, "subject": identity_key, "requested_at": requested_at},
                    )
                session.commit()
                session.refresh(user)
            return self._account(user, issuer, subject)

    def list_due_deletions(self, now: datetime) -> list[Account]:
        with self._session_factory() as session:
            users = session.exec(
                select(AuthUser).where(
                    col(AuthUser.deletion_purge_after).is_not(None),
                    col(AuthUser.deletion_purge_after) <= now,
                )
            ).all()
            return [
                self._account(user, self._configured_issuer, user.clerk_user_id)
                for user in users
            ]

    def create_export(
        self,
        *,
        export_id: str,
        task_id: str,
        issuer: str,
        subject: str,
        username: str,
        file_name: str,
        size_bytes: int,
        manifest_version: int,
        counts: dict[str, int],
        created_at: datetime,
        completed_at: datetime,
        expires_at: datetime,
    ) -> AccountExportRecord:
        identity_key = self._identity_key(issuer, subject)
        row = AccountExport(
            id=export_id,
            task_id=task_id,
            clerk_user_id=identity_key,
            issuer=issuer,
            username=username,
            file_name=file_name,
            size_bytes=size_bytes,
            manifest_version=manifest_version,
            counts=json.dumps(counts, ensure_ascii=False, sort_keys=True),
            created_at=created_at,
            completed_at=completed_at,
            expires_at=expires_at,
        )
        with self._session_factory() as session:
            session.add(row)
            session.commit()
            session.refresh(row)
            return self._export_record(row)

    def get_export(self, export_id: str) -> AccountExportRecord | None:
        with self._session_factory() as session:
            row = session.get(AccountExport, export_id)
            return self._export_record(row) if row is not None else None

    def list_expired_exports(self, now: datetime, *, limit: int = 200) -> list[AccountExportRecord]:
        with self._session_factory() as session:
            rows = session.exec(
                select(AccountExport)
                .where(
                    col(AccountExport.expires_at).is_not(None),
                    col(AccountExport.expires_at) <= now,
                )
                .order_by(col(AccountExport.expires_at), col(AccountExport.id))
                .limit(limit)
            ).all()
            return [self._export_record(row) for row in rows]

    def delete_export(self, export_id: str) -> bool:
        with self._session_factory() as session:
            result = cast(
                CursorResult[Any],
                session.execute(delete(AccountExport).where(col(AccountExport.id) == export_id)),
            )
            session.commit()
            return result.rowcount > 0

    def set_export_download_token(
        self,
        export_id: str,
        *,
        token_hash: str,
        token_expires_at: datetime,
    ) -> bool:
        with self._session_factory() as session:
            result = cast(
                CursorResult[Any],
                session.execute(
                    update(AccountExport)
                    .where(
                        col(AccountExport.id) == export_id,
                        col(AccountExport.downloaded_at).is_(None),
                    )
                    .values(
                        download_token_hash=token_hash,
                        download_token_expires_at=token_expires_at,
                    )
                ),
            )
            session.commit()
            return result.rowcount == 1

    def consume_export_download_token(
        self,
        export_id: str,
        *,
        token_hash: str,
        now: datetime,
    ) -> AccountExportRecord | None:
        with self._session_factory() as session:
            result = cast(
                CursorResult[Any],
                session.execute(
                    update(AccountExport)
                    .where(
                        col(AccountExport.id) == export_id,
                        col(AccountExport.download_token_hash) == token_hash,
                        col(AccountExport.downloaded_at).is_(None),
                        col(AccountExport.download_token_expires_at).is_not(None),
                        col(AccountExport.download_token_expires_at) > now,
                        col(AccountExport.expires_at).is_not(None),
                        col(AccountExport.expires_at) > now,
                    )
                    .values(
                        downloaded_at=now,
                        download_token_hash=None,
                        download_token_expires_at=None,
                    )
                ),
            )
            if result.rowcount != 1:
                session.rollback()
                return None
            session.commit()
            row = session.get(AccountExport, export_id)
            return self._export_record(row) if row is not None else None

    def check_deletion_allowed(self, issuer: str, storage_owner_key: str) -> bool:
        issuer = _require_identity_part(issuer, "issuer")
        if issuer != self._configured_issuer:
            raise AccountIssuerMismatchError("Clerk issuer does not match this account store")
        owner_key = _require_storage_owner_key(storage_owner_key)
        with self._session_factory() as session:
            user = session.exec(select(AuthUser).where(AuthUser.username == owner_key)).first()
            return user is not None

    def delete_by_storage_owner_key(self, issuer: str, storage_owner_key: str) -> bool:
        issuer = _require_identity_part(issuer, "issuer")
        if issuer != self._configured_issuer:
            raise AccountIssuerMismatchError("Clerk issuer does not match this account store")
        owner_key = _require_storage_owner_key(storage_owner_key)
        with self._session_factory() as session:
            user = session.exec(select(AuthUser).where(AuthUser.username == owner_key)).first()
            if user is None:
                return False
            parameters = {
                "subject": user.clerk_user_id,
                "issuer": issuer,
                "user_workspace": f"users/{user.username}",
                "legacy_workspace": user.username,
            }
            for statement in (
                *_DELETE_OWNED_ROWS,
                *SQLALCHEMY_ACCOUNT_DELETION_STATEMENTS,
            ):
                statement_parameters = {
                    name: value for name, value in parameters.items() if f":{name}" in statement
                }
                session.execute(text(statement), statement_parameters)
            session.commit()
        return True


_ACCOUNT_COLUMNS = """
id,
verified_email_normalized,
storage_owner_key,
balance,
role,
display_name,
setup_completed_at,
deletion_requested_at,
deletion_purge_after,
session_version
""".strip()

_INSERT_ACCOUNT = f"""
INSERT INTO users (
    id,
    clerk_issuer,
    clerk_subject,
    verified_email_normalized,
    storage_owner_key,
    balance
)
VALUES (
    :id,
    :issuer,
    :subject,
    :verified_email,
    :storage_owner_key,
    :balance
)
ON CONFLICT (clerk_issuer, clerk_subject) DO NOTHING
RETURNING {_ACCOUNT_COLUMNS}
""".strip()

_UPDATE_VERIFIED_EMAIL = f"""
UPDATE users
SET verified_email_normalized = :verified_email,
    updated_at = CURRENT_TIMESTAMP
WHERE clerk_issuer = :issuer
  AND clerk_subject = :subject
RETURNING {_ACCOUNT_COLUMNS}
""".strip()

_SELECT_ACCOUNT = f"""
SELECT {_ACCOUNT_COLUMNS}
FROM users
WHERE clerk_issuer = :issuer
  AND clerk_subject = :subject
""".strip()

_SELECT_ACCOUNT_BY_STORAGE_OWNER = f"""
SELECT clerk_subject, {_ACCOUNT_COLUMNS}
FROM users
WHERE clerk_issuer = :issuer
  AND storage_owner_key = :storage_owner_key
""".strip()

_COMPLETE_SETUP = f"""
UPDATE users
SET display_name = :display_name,
    setup_completed_at = CURRENT_TIMESTAMP,
    updated_at = CURRENT_TIMESTAMP
WHERE clerk_issuer = :issuer
  AND clerk_subject = :subject
  AND setup_completed_at IS NULL
RETURNING {_ACCOUNT_COLUMNS}
""".strip()

_UPDATE_DISPLAY_NAME = f"""
UPDATE users
SET display_name = :display_name,
    updated_at = CURRENT_TIMESTAMP
WHERE clerk_issuer = :issuer
  AND clerk_subject = :subject
  AND setup_completed_at IS NOT NULL
RETURNING {_ACCOUNT_COLUMNS}
""".strip()

_SELECT_DELETION_TARGET = """
SELECT id, clerk_issuer, clerk_subject
FROM users
WHERE clerk_issuer = :issuer
  AND storage_owner_key = :storage_owner_key
""".strip()

_SELECT_LEGACY_CLAIM = """
SELECT id FROM legacy_recovery_claims WHERE claimed_by_user_id = :user_id
UNION ALL
SELECT id FROM legacy_paid_token_carryover WHERE claimed_by_user_id = :user_id
LIMIT 1
""".strip()

_DELETE_ACCOUNT_LEDGER = DATA_API_ACCOUNT_DELETION_STATEMENTS

_SCHEDULE_DELETION_SQL = f"""
UPDATE users
SET deletion_requested_at = COALESCE(deletion_requested_at, :requested_at),
    deletion_purge_after = COALESCE(deletion_purge_after, :purge_after),
    session_version = CASE
        WHEN deletion_requested_at IS NULL THEN session_version + 1
        ELSE session_version
    END,
    updated_at = CURRENT_TIMESTAMP
WHERE clerk_issuer = :issuer
  AND clerk_subject = :subject
RETURNING {_ACCOUNT_COLUMNS}
""".strip()

_BEGIN_DELETION_PURGE_SQL = f"""
UPDATE users
SET deletion_requested_at = COALESCE(deletion_requested_at, :now),
    deletion_purge_after = :now,
    session_version = CASE
        WHEN deletion_requested_at IS NULL THEN session_version + 1
        ELSE session_version
    END,
    updated_at = CURRENT_TIMESTAMP
WHERE clerk_issuer = :issuer
  AND clerk_subject = :subject
RETURNING {_ACCOUNT_COLUMNS}
""".strip()

_DEACTIVATE_OWNER_SHARES_SQL = """
UPDATE note_shares
SET is_active = false,
    updated_at = :now
WHERE owner_clerk_user_id = :subject
  AND is_active = true
""".strip()

_RESTORE_OWNER_SHARES_SQL = """
UPDATE note_shares
SET is_active = true,
    updated_at = :now
WHERE owner_clerk_user_id = :subject
  AND is_active = false
  AND updated_at = :requested_at
  AND (expires_at IS NULL OR expires_at > :now)
""".strip()

_CANCEL_DELETION_SQL = f"""
UPDATE users
SET deletion_requested_at = NULL,
    deletion_purge_after = NULL,
    updated_at = CURRENT_TIMESTAMP
WHERE clerk_issuer = :issuer
  AND clerk_subject = :subject
RETURNING {_ACCOUNT_COLUMNS}
""".strip()

_LIST_DUE_DELETIONS_SQL = f"""
SELECT clerk_issuer, clerk_subject, {_ACCOUNT_COLUMNS}
FROM users
WHERE deletion_purge_after IS NOT NULL
  AND deletion_purge_after <= :now
ORDER BY deletion_purge_after
""".strip()

_EXPORT_COLUMNS = """
id,
task_id,
clerk_user_id,
issuer,
username,
file_name,
size_bytes,
manifest_version,
counts,
created_at,
completed_at,
expires_at,
download_token_hash,
download_token_expires_at,
downloaded_at
""".strip()

_INSERT_EXPORT_SQL = f"""
INSERT INTO account_exports (
    id,
    task_id,
    clerk_user_id,
    issuer,
    username,
    file_name,
    size_bytes,
    manifest_version,
    counts,
    created_at,
    completed_at,
    expires_at
)
VALUES (
    :id,
    :task_id,
    :clerk_user_id,
    :issuer,
    :username,
    :file_name,
    :size_bytes,
    :manifest_version,
    :counts,
    :created_at,
    :completed_at,
    :expires_at
)
RETURNING {_EXPORT_COLUMNS}
""".strip()

_SELECT_EXPORT_SQL = f"""
SELECT {_EXPORT_COLUMNS}
FROM account_exports
WHERE id = :id
""".strip()

_SET_EXPORT_TOKEN_SQL = """
UPDATE account_exports
SET download_token_hash = :token_hash,
    download_token_expires_at = :token_expires_at
WHERE id = :id
  AND downloaded_at IS NULL
RETURNING id
""".strip()

_CONSUME_EXPORT_TOKEN_SQL = f"""
UPDATE account_exports
SET downloaded_at = :now,
    download_token_hash = NULL,
    download_token_expires_at = NULL
WHERE id = :id
  AND download_token_hash = :token_hash
  AND downloaded_at IS NULL
  AND download_token_expires_at IS NOT NULL
  AND download_token_expires_at > :now
  AND expires_at IS NOT NULL
  AND expires_at > :now
RETURNING {_EXPORT_COLUMNS}
""".strip()

_LIST_EXPIRED_EXPORTS_SQL = f"""
SELECT {_EXPORT_COLUMNS}
FROM account_exports
WHERE expires_at IS NOT NULL
  AND expires_at <= :now
ORDER BY expires_at, id
LIMIT :limit
""".strip()

_DELETE_EXPORT_SQL = """
DELETE FROM account_exports
WHERE id = :id
""".strip()

_INSERT_SIGNUP_GRANT = """
INSERT INTO token_transactions (
    id,
    user_id,
    amount,
    transaction_type,
    grant_key
)
VALUES (
    :id,
    :user_id,
    :amount,
    'signup',
    :grant_key
)
""".strip()


class DataApiAccountStore:
    """Aurora adapter over explicit RDS Data API transactions."""

    def __init__(
        self,
        database: DataApiDatabase,
        *,
        initial_token_balance: Decimal,
    ) -> None:
        self._database = database
        self._initial_token_balance = Decimal(initial_token_balance)
        if self._initial_token_balance < 0:
            raise ValueError("Initial token balance cannot be negative")

    @staticmethod
    def _parse_datetime(value: object) -> datetime | None:
        if value is None:
            return None
        if isinstance(value, datetime):
            if value.tzinfo is not None:
                return value.astimezone(timezone.utc).replace(tzinfo=None)
            return value
        if isinstance(value, str):
            normalized = value.strip()
            if not normalized:
                return None
            if normalized.endswith("Z"):
                normalized = normalized[:-1] + "+00:00"
            try:
                parsed = datetime.fromisoformat(normalized)
            except ValueError:
                return None
            if parsed.tzinfo is not None:
                parsed = parsed.astimezone(timezone.utc).replace(tzinfo=None)
            return parsed
        return None

    @staticmethod
    def _account(row: dict[str, object], issuer: str, subject: str) -> Account:
        display_name = row.get("display_name")
        return Account(
            id=str(row["id"]),
            issuer=issuer,
            subject=subject,
            verified_email_normalized=str(row["verified_email_normalized"]),
            storage_owner_key=str(row["storage_owner_key"]),
            token_balance=Decimal(str(row["balance"])),
            role=str(row["role"]),
            display_name=str(display_name) if display_name is not None else None,
            setup_complete=row.get("setup_completed_at") is not None,
            deletion_requested_at=DataApiAccountStore._parse_datetime(row.get("deletion_requested_at")),
            deletion_purge_after=DataApiAccountStore._parse_datetime(row.get("deletion_purge_after")),
            session_version=int(str(row.get("session_version") or 0)),
        )

    @staticmethod
    def _export_record(row: dict[str, object]) -> AccountExportRecord:
        counts: dict[str, int] = {}
        raw_counts = row.get("counts")
        if isinstance(raw_counts, str) and raw_counts:
            try:
                loaded = json.loads(raw_counts)
                if isinstance(loaded, dict):
                    counts = {str(key): int(value) for key, value in loaded.items()}
            except (TypeError, ValueError):
                counts = {}
        elif isinstance(raw_counts, dict):
            counts = {str(key): int(value) for key, value in raw_counts.items()}
        return AccountExportRecord(
            id=str(row["id"]),
            task_id=str(row["task_id"]),
            clerk_user_id=str(row["clerk_user_id"]),
            issuer=str(row.get("issuer") or ""),
            username=str(row["username"]),
            file_name=str(row["file_name"]),
            size_bytes=int(str(row.get("size_bytes") or 0)),
            manifest_version=int(str(row.get("manifest_version") or 1)),
            counts=counts,
            created_at=DataApiAccountStore._parse_datetime(row.get("created_at")) or _utc_now(),
            completed_at=DataApiAccountStore._parse_datetime(row.get("completed_at")),
            expires_at=DataApiAccountStore._parse_datetime(row.get("expires_at")),
            download_token_hash=(
                str(row["download_token_hash"]) if row.get("download_token_hash") is not None else None
            ),
            download_token_expires_at=DataApiAccountStore._parse_datetime(row.get("download_token_expires_at")),
            downloaded_at=DataApiAccountStore._parse_datetime(row.get("downloaded_at")),
        )

    def sync_verified(self, identity: VerifiedClerkIdentity) -> Account:
        account_id = str(uuid4())
        parameters = {
            "id": account_id,
            "issuer": identity.issuer,
            "subject": identity.subject,
            "verified_email": identity.verified_primary_email,
            "storage_owner_key": _storage_owner_key(),
            "balance": self._initial_token_balance,
        }
        with self._database.transaction() as transaction:
            rows = transaction.query(_INSERT_ACCOUNT, parameters)
            if rows:
                affected = transaction.execute(
                    _INSERT_SIGNUP_GRANT,
                    {
                        "id": str(uuid4()),
                        "user_id": rows[0]["id"],
                        "amount": self._initial_token_balance,
                        "grant_key": _signup_grant_key(str(rows[0]["id"])),
                    },
                )
                if affected != 1:
                    raise AccountStoreError("Initial signup grant was not recorded")
            else:
                rows = transaction.query(_UPDATE_VERIFIED_EMAIL, parameters)
            if len(rows) != 1:
                raise AccountStoreError("Verified account synchronization returned no account")
            account = self._account(rows[0], identity.issuer, identity.subject)
        return account

    def get(self, issuer: str, subject: str) -> Account | None:
        issuer = _require_identity_part(issuer, "issuer")
        subject = _require_identity_part(subject, "subject")
        with self._database.transaction() as transaction:
            rows = transaction.query(_SELECT_ACCOUNT, {"issuer": issuer, "subject": subject})
        if not rows:
            return None
        if len(rows) != 1:
            raise AccountStoreError("Account identity returned more than one row")
        return self._account(rows[0], issuer, subject)

    def get_by_storage_owner_key(
        self,
        issuer: str,
        storage_owner_key: str,
    ) -> Account | None:
        issuer = _require_identity_part(issuer, "issuer")
        owner_key = _require_storage_owner_key(storage_owner_key)
        with self._database.transaction() as transaction:
            rows = transaction.query(
                _SELECT_ACCOUNT_BY_STORAGE_OWNER,
                {"issuer": issuer, "storage_owner_key": owner_key},
            )
        if not rows:
            return None
        if len(rows) != 1:
            raise AccountStoreError("Storage owner key returned more than one account")
        return self._account(rows[0], issuer, str(rows[0]["clerk_subject"]))

    def complete_setup(self, issuer: str, subject: str, display_name: str) -> Account:
        issuer = _require_identity_part(issuer, "issuer")
        subject = _require_identity_part(subject, "subject")
        normalized = _display_name(display_name)
        parameters = {
            "issuer": issuer,
            "subject": subject,
            "display_name": normalized,
        }
        with self._database.transaction() as transaction:
            rows = transaction.query(_COMPLETE_SETUP, parameters)
            if not rows:
                rows = transaction.query(_SELECT_ACCOUNT, parameters)
                if not rows:
                    raise AccountNotFoundError("User Account was not found")
                if rows[0].get("display_name") != normalized:
                    raise AccountSetupConflictError(
                        "User Account setup was already completed with another display name"
                    )
            if len(rows) != 1:
                raise AccountStoreError("Account setup returned more than one row")
            account = self._account(rows[0], issuer, subject)
        return account

    def update_display_name(self, issuer: str, subject: str, display_name: str) -> Account:
        issuer = _require_identity_part(issuer, "issuer")
        subject = _require_identity_part(subject, "subject")
        normalized = _display_name(display_name)
        parameters = {
            "issuer": issuer,
            "subject": subject,
            "display_name": normalized,
        }
        with self._database.transaction() as transaction:
            rows = transaction.query(_UPDATE_DISPLAY_NAME, parameters)
            if not rows:
                existing = transaction.query(_SELECT_ACCOUNT, parameters)
                if not existing:
                    raise AccountNotFoundError("User Account was not found")
                raise AccountSetupRequiredError("User Account setup must be completed first")
            if len(rows) != 1:
                raise AccountStoreError("Display-name update returned more than one row")
            account = self._account(rows[0], issuer, subject)
        return account

    def schedule_deletion(
        self,
        issuer: str,
        subject: str,
        *,
        requested_at: datetime,
        purge_after: datetime,
    ) -> Account | None:
        issuer = _require_identity_part(issuer, "issuer")
        subject = _require_identity_part(subject, "subject")
        with self._database.transaction() as transaction:
            rows = transaction.query(
                _SCHEDULE_DELETION_SQL,
                {"issuer": issuer, "subject": subject, "requested_at": requested_at, "purge_after": purge_after},
            )
            if not rows:
                return None
            transaction.execute(
                _DEACTIVATE_OWNER_SHARES_SQL,
                {"subject": subject, "now": requested_at},
            )
            account = self._account(rows[0], issuer, subject)
        return account

    def begin_deletion_purge(
        self,
        issuer: str,
        subject: str,
        *,
        now: datetime,
    ) -> Account | None:
        issuer = _require_identity_part(issuer, "issuer")
        subject = _require_identity_part(subject, "subject")
        with self._database.transaction() as transaction:
            rows = transaction.query(
                _BEGIN_DELETION_PURGE_SQL,
                {"issuer": issuer, "subject": subject, "now": now},
            )
            if not rows:
                return None
            transaction.execute(
                _DEACTIVATE_OWNER_SHARES_SQL,
                {"subject": subject, "now": now},
            )
            account = self._account(rows[0], issuer, subject)
        return account

    def cancel_deletion(self, issuer: str, subject: str) -> Account | None:
        issuer = _require_identity_part(issuer, "issuer")
        subject = _require_identity_part(subject, "subject")
        with self._database.transaction() as transaction:
            current = transaction.query(_SELECT_ACCOUNT, {"issuer": issuer, "subject": subject})
            if not current:
                return None
            requested_at = self._parse_datetime(current[0].get("deletion_requested_at"))
            rows = transaction.query(_CANCEL_DELETION_SQL, {"issuer": issuer, "subject": subject})
            if not rows:
                return None
            if requested_at is not None:
                transaction.execute(
                    _RESTORE_OWNER_SHARES_SQL,
                    {"subject": subject, "requested_at": requested_at, "now": _utc_now()},
                )
            account = self._account(rows[0], issuer, subject)
        return account

    def list_due_deletions(self, now: datetime) -> list[Account]:
        with self._database.transaction() as transaction:
            rows = transaction.query(_LIST_DUE_DELETIONS_SQL, {"now": now})
        return [
            self._account(row, str(row["clerk_issuer"]), str(row["clerk_subject"]))
            for row in rows
        ]

    def create_export(
        self,
        *,
        export_id: str,
        task_id: str,
        issuer: str,
        subject: str,
        username: str,
        file_name: str,
        size_bytes: int,
        manifest_version: int,
        counts: dict[str, int],
        created_at: datetime,
        completed_at: datetime,
        expires_at: datetime,
    ) -> AccountExportRecord:
        issuer = _require_identity_part(issuer, "issuer")
        subject = _require_identity_part(subject, "subject")
        parameters = {
            "id": export_id,
            "task_id": task_id,
            "clerk_user_id": subject,
            "issuer": issuer,
            "username": username,
            "file_name": file_name,
            "size_bytes": size_bytes,
            "manifest_version": manifest_version,
            "counts": json.dumps(counts, ensure_ascii=False, sort_keys=True),
            "created_at": created_at,
            "completed_at": completed_at,
            "expires_at": expires_at,
        }
        with self._database.transaction() as transaction:
            rows = transaction.query(_INSERT_EXPORT_SQL, parameters)
        if len(rows) != 1:
            raise AccountStoreError("Account export creation returned no row")
        return self._export_record(rows[0])

    def get_export(self, export_id: str) -> AccountExportRecord | None:
        with self._database.transaction() as transaction:
            rows = transaction.query(_SELECT_EXPORT_SQL, {"id": export_id})
        if not rows:
            return None
        if len(rows) != 1:
            raise AccountStoreError("Account export lookup returned more than one row")
        return self._export_record(rows[0])

    def list_expired_exports(self, now: datetime, *, limit: int = 200) -> list[AccountExportRecord]:
        with self._database.transaction() as transaction:
            rows = transaction.query(_LIST_EXPIRED_EXPORTS_SQL, {"now": now, "limit": int(limit)})
        return [self._export_record(row) for row in rows]

    def delete_export(self, export_id: str) -> bool:
        with self._database.transaction() as transaction:
            updated = transaction.execute(_DELETE_EXPORT_SQL, {"id": export_id})
        return updated > 0

    def set_export_download_token(
        self,
        export_id: str,
        *,
        token_hash: str,
        token_expires_at: datetime,
    ) -> bool:
        with self._database.transaction() as transaction:
            rows = transaction.query(
                _SET_EXPORT_TOKEN_SQL,
                {"id": export_id, "token_hash": token_hash, "token_expires_at": token_expires_at},
            )
        return bool(rows)

    def consume_export_download_token(
        self,
        export_id: str,
        *,
        token_hash: str,
        now: datetime,
    ) -> AccountExportRecord | None:
        with self._database.transaction() as transaction:
            rows = transaction.query(
                _CONSUME_EXPORT_TOKEN_SQL,
                {"id": export_id, "token_hash": token_hash, "now": now},
            )
        if not rows:
            return None
        return self._export_record(rows[0])

    def check_deletion_allowed(self, issuer: str, storage_owner_key: str) -> bool:
        issuer = _require_identity_part(issuer, "issuer")
        owner_key = _require_storage_owner_key(storage_owner_key)
        with self._database.transaction() as transaction:
            rows = transaction.query(
                _SELECT_DELETION_TARGET,
                {"issuer": issuer, "storage_owner_key": owner_key},
            )
            if not rows:
                return False
            user_id = str(rows[0]["id"])
            if transaction.query(_SELECT_LEGACY_CLAIM, {"user_id": user_id}):
                raise AccountDeletionBlockedError("User Account holds a legacy recovery claim")
        return True

    def delete_by_storage_owner_key(self, issuer: str, storage_owner_key: str) -> bool:
        issuer = _require_identity_part(issuer, "issuer")
        owner_key = _require_storage_owner_key(storage_owner_key)
        with self._database.transaction() as transaction:
            rows = transaction.query(
                _SELECT_DELETION_TARGET,
                {"issuer": issuer, "storage_owner_key": owner_key},
            )
            if not rows:
                return False
            user_id = str(rows[0]["id"])
            if transaction.query(_SELECT_LEGACY_CLAIM, {"user_id": user_id}):
                raise AccountDeletionBlockedError("User Account holds a legacy recovery claim")
            issuer = str(rows[0]["clerk_issuer"])
            subject = str(rows[0]["clerk_subject"])
            all_parameters = {
                "subject": subject,
                "issuer": issuer,
                "user_workspace": f"users/{owner_key}",
                "legacy_workspace": owner_key,
            }
            for statement in _DELETE_OWNED_ROWS:
                parameters = {
                    name: value for name, value in all_parameters.items() if f":{name}" in statement
                }
                transaction.execute(statement, parameters)
            for statement in _DELETE_ACCOUNT_LEDGER:
                transaction.execute(statement, {"user_id": user_id})
        return True
