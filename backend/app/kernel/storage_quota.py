"""Per-user storage quota: 1 GiB by default, adjustable in settings or by an administrator."""

from __future__ import annotations

from app.core.config import settings

DEFAULT_STORAGE_QUOTA_BYTES = 1024**3
MAX_STORAGE_QUOTA_BYTES = 1024**5


class StorageQuotaError(ValueError):
    """The requested storage quota is out of range."""


def validate_storage_quota(value: int) -> int:
    if not isinstance(value, int) or isinstance(value, bool):
        raise StorageQuotaError("Storage quota must be an integer number of bytes")
    if value < 1 or value > MAX_STORAGE_QUOTA_BYTES:
        raise StorageQuotaError("Storage quota is out of range")
    return value


def _is_data_api() -> bool:
    return settings.PERSISTENCE_BACKEND.strip().lower() == "data_api"


def get_storage_quota_bytes(clerk_user_id: str) -> int:
    """The account's quota in bytes, or the 1 GiB default when none is stored."""
    if _is_data_api():
        from app.persistence import task_jobs

        with task_jobs._database().transaction() as transaction:
            rows = transaction.query(
                "SELECT storage_quota_bytes FROM users WHERE clerk_subject = CAST(:id AS TEXT)",
                {"id": clerk_user_id},
            )
        if rows and rows[0].get("storage_quota_bytes") is not None:
            return int(rows[0]["storage_quota_bytes"])
        return DEFAULT_STORAGE_QUOTA_BYTES
    from sqlmodel import Session

    from app.core.db import engine
    from app.core.db_models import AuthUser

    with Session(engine) as session:
        row = session.get(AuthUser, clerk_user_id)
        if row is not None and row.storage_quota_bytes is not None:
            return int(row.storage_quota_bytes)
    return DEFAULT_STORAGE_QUOTA_BYTES


def set_storage_quota_bytes(clerk_user_id: str, quota_bytes: int) -> int:
    """Store the account's quota; returns the normalized value."""
    value = validate_storage_quota(quota_bytes)
    if _is_data_api():
        from app.persistence import task_jobs

        with task_jobs._database().transaction() as transaction:
            rows = transaction.query(
                "UPDATE users SET storage_quota_bytes = :quota WHERE clerk_subject = CAST(:id AS TEXT) "
                "RETURNING storage_quota_bytes",
                {"id": clerk_user_id, "quota": value},
            )
        if not rows:
            raise StorageQuotaError("Account not found")
        return int(rows[0]["storage_quota_bytes"])
    from sqlmodel import Session

    from app.core.db import engine
    from app.core.db_models import AuthUser

    with Session(engine) as session:
        row = session.get(AuthUser, clerk_user_id)
        if row is None:
            raise StorageQuotaError("Account not found")
        row.storage_quota_bytes = value
        session.add(row)
        session.commit()
    return value
