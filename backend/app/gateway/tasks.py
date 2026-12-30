"""Periodic Celery task that reclaims expired gateway compatibility reservations."""

from celery import shared_task

from app.gateway.billing import reclaim_expired_compat_reservations
from app.shared.logger import get_logger

logger = get_logger(__name__)

RECLAIM_TASK_NAME = "reclaim_gateway_reservations"


@shared_task(name=RECLAIM_TASK_NAME)
def reclaim_gateway_reservations_task() -> int:
    """Settle expired gateway compatibility reservations and return the count."""
    reclaimed = reclaim_expired_compat_reservations()
    logger.info(
        "Gateway reservation reclaim finished: %d reservation(s) settled",
        reclaimed,
        extra={
            "event_domain": "billing",
            "event_action": "gateway_compat_reclaim",
            "event_outcome": "success",
            "fields": {"reclaimed": reclaimed},
        },
    )
    return reclaimed
