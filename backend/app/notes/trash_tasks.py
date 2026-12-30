"""Periodic Celery task that purges expired trash for every user."""

from celery import shared_task

from app.chat.attachments import reclaim_orphan_attachments
from app.notes import trash
from app.shared.logger import get_logger

logger = get_logger(__name__)

PURGE_TASK_NAME = "purge_expired_trash"


@shared_task(name=PURGE_TASK_NAME)
def purge_expired_trash_task() -> int:
    """Purge expired trash, reclaim orphan chat attachments, and apply kernel retention."""
    outcome = trash.purge_expired()
    reclaimed = reclaim_orphan_attachments()
    retained = 0
    try:
        from app.kernel.retention import run_retention_for_all_users

        retained = run_retention_for_all_users(purge_trash_age=False)
    except Exception:
        logger.warning("Periodic retention cleanup failed", exc_info=True)
    logger.info(
        "Trash purge finished: %d item(s) deleted, %d failed, %d orphan attachment(s) reclaimed, "
        "%d account(s) retained",
        outcome.purged,
        outcome.failed,
        reclaimed,
        retained,
    )
    return outcome.purged
