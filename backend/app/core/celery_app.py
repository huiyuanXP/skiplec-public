import logging
import os
import threading
from time import monotonic

import sentry_sdk
from celery import Celery, signals
from kombu import Queue
from sentry_sdk.integrations.celery import CeleryIntegration
from sentry_sdk.integrations.logging import LoggingIntegration

from app.core.config import settings
from app.document_parsing.task_config import QueueType, get_task_routes
from app.shared.logger import get_logger
from app.shared.sentry_filtering import sentry_before_send

_startup_logger = get_logger(__name__)


@signals.worker_init.connect
def start_plugins(**kwargs):
    from app import operation_catalog  # noqa: F401
    from app.core.db import engine
    from app.plugin_host import host

    # Prefork children inherit the registry. The API owns the monitor.
    existing = set(threading.enumerate())
    try:
        host.start(monitor=False)
    finally:
        engine.dispose()
    # AnyIO retires idle workers 10 seconds after reading a synchronous MCP resource.
    # Bound the total wait so a stuck plugin cannot block worker startup.
    deadline = monotonic() + 11
    for thread in set(threading.enumerate()) - existing:
        thread.join(timeout=max(0, deadline - monotonic()))
        if thread.is_alive():
            _startup_logger.warning("Plugin activation thread still running before prefork: %s", thread.name)


@signals.worker_process_init.connect
def reset_worker_pool(**kwargs):
    from app.core.db import engine

    engine.dispose(close=False)


@signals.celeryd_init.connect
def init_sentry(**kwargs):
    """Initialize Sentry in each Celery worker process on startup."""
    dsn = os.getenv("SENTRY_DSN", "")
    if not dsn:
        return
    try:
        init_options = {
            "dsn": dsn,
            "environment": os.getenv("ENV", "production"),
            "integrations": [
                CeleryIntegration(),
                LoggingIntegration(level=logging.INFO, event_level=logging.ERROR),
            ],
            "traces_sample_rate": 0.2,
            "send_default_pii": False,
            "include_local_variables": False,
            "before_send": sentry_before_send,
        }
        release = os.getenv("SENTRY_RELEASE", "")
        if release:
            init_options["release"] = release
        sentry_sdk.init(**init_options)
    except Exception:
        _startup_logger.warning("Sentry init failed in worker", exc_info=True)


# Initialize Celery
# Broker URL comes from environment variable or defaults to local redis
broker_url = os.getenv("REDIS_URL", "redis://localhost:6379/0")
backend_url = os.getenv("REDIS_URL", "redis://localhost:6379/0")

celery_app = Celery(
    "worker",
    broker=broker_url,
    backend=backend_url,
    include=[
        "app.document_parsing.celery_tasks",
        "app.notes.trash_tasks",
        "app.auth.account_tasks",
        "app.gateway.tasks",
    ],
)

# Build queue list from QueueType enum
# Must set routing_key explicitly, otherwise Kombu uses default_queue's key for all queues
task_queues = tuple(Queue(q.value, routing_key=q.value) for q in QueueType)

celery_app.conf.update(
    task_serializer="json",
    accept_content=["json"],
    result_serializer="json",
    timezone="UTC",
    enable_utc=True,
    # Queues (domain-based routing)
    task_default_queue=QueueType.DEFAULT.value,
    task_queues=task_queues,
    # Task routes from centralized registry
    task_routes=get_task_routes(),
    # Worker settings
    # Note: worker_concurrency is ignored when --autoscale is used on CLI.
    # Production (Railway) uses --autoscale=8,1 (hardcoded in start command because
    # Railway does NOT expand shell variables like ${VAR:-default} in start commands).
    worker_concurrency=int(os.getenv("WORKER_CONCURRENCY", 1)),
    worker_prefetch_multiplier=1,
    # Recycle worker processes after N tasks to prevent memory accumulation.
    # Python's heap allocator rarely returns freed memory to the OS, so long-lived
    # workers grow indefinitely. This is the standard production fix.
    worker_max_tasks_per_child=int(os.getenv("WORKER_MAX_TASKS_PER_CHILD", 10)),
    # Acknowledge tasks AFTER completion (not on receipt). If a worker crashes
    # mid-task (e.g., OOM kill), the unacknowledged task is requeued automatically.
    task_acks_late=True,
    task_reject_on_worker_lost=True,
    # With late acks, Redis redelivers any task still unacknowledged after the
    # visibility timeout; keep it above the longest task so work runs once.
    broker_transport_options={"visibility_timeout": settings.CELERY_VISIBILITY_TIMEOUT_SECONDS},
    # Run by the worker started with `-B` (see deploy/docker-compose.local.yml).
    beat_schedule={
        "purge-expired-trash": {"task": "purge_expired_trash", "schedule": 3600.0},
        "purge-expired-accounts": {"task": "purge_expired_accounts", "schedule": 3600.0},
        "purge-expired-account-exports": {"task": "purge_expired_account_exports", "schedule": 3600.0},
        "reclaim-gateway-reservations": {"task": "reclaim_gateway_reservations", "schedule": 900.0},
    },
)
