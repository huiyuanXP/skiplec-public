"""Periodic Celery tasks for account deletion and export retention."""

from celery import shared_task

from app.auth.account_deletion import purge_due_deletions
from app.auth.account_export import purge_expired_exports
from app.shared.logger import get_logger

logger = get_logger(__name__)

PURGE_ACCOUNTS_TASK_NAME = "purge_expired_accounts"
PURGE_EXPORTS_TASK_NAME = "purge_expired_account_exports"


@shared_task(name=PURGE_ACCOUNTS_TASK_NAME)
def purge_expired_accounts_task() -> int:
    """Permanently remove every account past its seven-day deletion grace period."""
    outcome = purge_due_deletions()
    logger.info(
        "Account deletion purge finished: %d account(s) purged, %d failed",
        outcome.purged,
        outcome.failed,
    )
    return outcome.purged


@shared_task(name=PURGE_EXPORTS_TASK_NAME)
def purge_expired_account_exports_task() -> int:
    """Delete export archives and records past their seven-day retention."""
    purged = purge_expired_exports()
    logger.info("Expired account export cleanup finished: %d export(s) purged", purged)
    return purged
