"""Settle Celery tasks whose worker and queued message are both gone.

A queued Celery message moves from a queue list to the ``unacked`` hash while a
worker runs it, and the worker holds the advisory lock ``task-run:{run_id}``
while the body runs. A task whose message is in neither Redis place, whose lock
is free, and whose database has been up long enough for workers to take their
locks has lost its executor and becomes ``timed_out`` so the user can retry at
once.
"""

from __future__ import annotations

import json
import os
import time
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any

import redis
from sqlalchemy import text
from sqlmodel import Session, col, select

from app.core.config import settings
from app.core.db import engine
from app.core.db_models import TaskJob
from app.document_parsing.task_config import QueueType
from app.document_parsing.task_service import (
    TERMINAL_STATUSES,
    Task,
    TaskStatus,
    TaskType,
    _execution_run_id,
    task_manager,
)
from app.persistence import task_jobs
from app.shared.logger import get_logger

logger = get_logger(__name__)

RUN_START_GRACE = timedelta(seconds=60)
CONFIRM_DELAY_SECONDS = 2.0
LOST_RUN_MESSAGE = "The background worker stopped before finishing. Try again."

# kombu's Redis transport separates a queue from its priority step with this separator.
_KOMBU_PRIORITY_SEP = "\x06\x16"
_KOMBU_PRIORITY_STEPS = (3, 6, 9)

_LOCK_HELD_SQL = """
SELECT 1 AS held FROM pg_locks l
WHERE l.locktype = 'advisory' AND l.granted AND l.objsubid = 1
  AND (
    (CASE WHEN l.classid::text::numeric >= 2147483648
          THEN l.classid::text::numeric - 4294967296
          ELSE l.classid::text::numeric END) * 4294967296
    + l.objid::text::numeric
  ) = hashtextextended(:name, 0)::numeric
LIMIT 1
"""


@dataclass(frozen=True)
class _QueueSnapshot:
    queued: frozenset[str]
    unacked: dict[str, float | None]


def _data_api_backend() -> bool:
    return settings.PERSISTENCE_BACKEND.strip().lower() == "data_api"


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _as_utc(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


def _text(value: Any) -> str:
    if isinstance(value, bytes):
        return value.decode()
    return str(value)


def _warn(reason: str) -> None:
    logger.warning(
        "Could not settle lost runs: %s",
        reason,
        exc_info=True,
        extra={
            "event_domain": "task",
            "event_action": "settle_lost_runs",
            "event_outcome": "degraded",
        },
    )


def _redis_client() -> redis.Redis:
    pool = redis.ConnectionPool.from_url(
        os.getenv("REDIS_URL", "redis://localhost:6379/0"),
        decode_responses=True,
        socket_connect_timeout=2.0,
        socket_timeout=2.0,
    )
    return redis.Redis(connection_pool=pool)


def _queue_keys() -> list[str]:
    keys: list[str] = []
    for queue in QueueType:
        keys.append(queue.value)
        keys.extend(f"{queue.value}{_KOMBU_PRIORITY_SEP}{step}" for step in _KOMBU_PRIORITY_STEPS)
    return keys


def _message_id(message: Any) -> str | None:
    if not isinstance(message, dict):
        return None
    headers = message.get("headers")
    if not isinstance(headers, dict):
        return None
    task_id = headers.get("id")
    if isinstance(task_id, bytes):
        task_id = task_id.decode()
    return task_id if isinstance(task_id, str) and task_id else None


def _read_queue_snapshot(client: Any) -> _QueueSnapshot:
    queued: set[str] = set()
    for key in _queue_keys():
        for raw in client.lrange(key, 0, -1) or []:
            message = raw if isinstance(raw, dict) else json.loads(_text(raw))
            task_id = _message_id(message)
            if task_id:
                queued.add(task_id)

    scores: dict[str, float] = {}
    for member, score in client.zrange("unacked_index", 0, -1, withscores=True) or []:
        scores[_text(member)] = float(score)

    unacked: dict[str, float | None] = {}
    for field, raw in (client.hgetall("unacked") or {}).items():
        payload = raw if isinstance(raw, list) else json.loads(_text(raw))
        message = payload[0] if isinstance(payload, list) and payload else payload
        task_id = _message_id(message)
        if not task_id:
            continue
        properties = message.get("properties") if isinstance(message, dict) else None
        delivery_tag = properties.get("delivery_tag") if isinstance(properties, dict) else None
        if not isinstance(delivery_tag, str):
            delivery_tag = _text(field)
        unacked[task_id] = scores.get(delivery_tag)
    return _QueueSnapshot(frozenset(queued), unacked)


def _postgres_started_at() -> datetime:
    if _data_api_backend():
        with task_jobs._database().transaction() as transaction:
            rows = transaction.query("SELECT pg_postmaster_start_time() AS started_at", {})
        value = rows[0]["started_at"]
        if isinstance(value, str):
            value = datetime.fromisoformat(value.replace("Z", "+00:00"))
        return _as_utc(value)
    with engine.begin() as connection:
        value = connection.execute(text("SELECT pg_postmaster_start_time()")).scalar_one()
    return _as_utc(value)


def _advisory_lock_held(name: str) -> bool:
    if _data_api_backend():
        with task_jobs._database().transaction() as transaction:
            rows = transaction.query(_LOCK_HELD_SQL, {"name": name})
        return bool(rows)
    with engine.begin() as connection:
        return connection.execute(text(_LOCK_HELD_SQL), {"name": name}).scalar_one_or_none() is not None


def _run_id(task: Task) -> str | None:
    return _execution_run_id(task.result)


def is_celery_task(task: Task) -> bool:
    if task.status not in (TaskStatus.PENDING, TaskStatus.PROCESSING):
        return False
    execution = task.result.get("execution") if isinstance(task.result, dict) else None
    if not isinstance(execution, dict) or execution.get("backend") != "celery":
        return False
    return _run_id(task) is not None


def _stale_enough(task: Task, now: datetime) -> bool:
    if task.updated_at is None:
        return False
    return _as_utc(task.updated_at) <= now - RUN_START_GRACE


def _looks_lost(task: Task, snapshot: _QueueSnapshot, now: datetime) -> bool:
    run_id = _run_id(task)
    if run_id is None or not _stale_enough(task, now):
        return False
    cutoff = now - RUN_START_GRACE
    if run_id in snapshot.queued:
        return False
    if run_id in snapshot.unacked:
        delivered_at = snapshot.unacked[run_id]
        if delivered_at is None or delivered_at >= cutoff.timestamp():
            return False
    if _advisory_lock_held(f"task-run:{run_id}"):
        return False
    if _postgres_started_at() >= cutoff:
        return False
    return True


def _latest_or(task: Task) -> Task:
    try:
        latest = task_manager.get_task(task.id, strict=True)
    except Exception:
        return task
    if latest is None or latest == task:
        return task
    return latest


def _same_or_original(current: Task, original: Task) -> Task:
    return original if current == original else current


def _prerequisite_ids(task: Task) -> list[str]:
    if task.type is not TaskType.NOTE_GENERATION:
        return []
    workflow = (task.result or {}).get("workflow")
    if not isinstance(workflow, dict):
        return []
    ids: list[str] = []
    for key in ("slides_task_id", "recording_task_id"):
        value = workflow.get(key)
        if isinstance(value, str) and value:
            ids.append(value)
    return ids


def _active_different_run_prerequisites(task: Task, now: datetime) -> list[Task]:
    """Prerequisites whose other run is unfinished or still finishing its chord callback."""
    run_id = _run_id(task)
    prerequisites: list[Task] = []
    for prereq_id in _prerequisite_ids(task):
        prereq = task_manager.get_task(prereq_id, strict=True)
        if prereq is None:
            continue
        prereq_run_id = _execution_run_id(prereq.result)
        if prereq_run_id == run_id:
            continue
        if prereq.status not in TERMINAL_STATUSES:
            prerequisites.append(prereq)
            continue
        if prereq_run_id is not None and _advisory_lock_held(f"task-run:{prereq_run_id}"):
            prerequisites.append(prereq)
            continue
        # Celery sends the chord callback after the finished worker releases its
        # lock, and Redis retries while storing the result can stretch that gap.
        if prereq.status is TaskStatus.COMPLETED and not _stale_enough(prereq, now):
            prerequisites.append(prereq)
    return prerequisites


def _settle_prerequisites(task: Task, now: datetime) -> bool:
    waiting = _active_different_run_prerequisites(task, now)
    if not waiting:
        return False
    for prereq in waiting:
        settle_lost_run(prereq)
    return bool(_active_different_run_prerequisites(task, now))


def _expire_lost(task: Task) -> bool:
    if task.type is TaskType.PAPER_PARSE:
        from app.paper_reader.parse_job import timeout_paper_parse_task

        return bool(
            timeout_paper_parse_task(
                task.id,
                idle=RUN_START_GRACE,
                error_message=LOST_RUN_MESSAGE,
            )
        )
    return task_manager.expire_task(task.id, idle=RUN_START_GRACE, error_message=LOST_RUN_MESSAGE)


def settle_lost_run(task: Task) -> Task:
    """Time out a queued or running Celery task that no worker holds and no queue still carries."""
    if not is_celery_task(task):
        return task
    now = _now()
    if not _stale_enough(task, now):
        return task
    try:
        snapshot = _read_queue_snapshot(_redis_client())
        if not _looks_lost(task, snapshot, now):
            return _latest_or(task)
        if _settle_prerequisites(task, now):
            return _latest_or(task)
    except Exception:
        _warn(f"checking task {task.id}")
        return task

    time.sleep(CONFIRM_DELAY_SECONDS)
    latest = task
    try:
        current = task_manager.get_task(task.id, strict=True)
        if current is None:
            return task
        latest = current
        if not is_celery_task(latest):
            return _same_or_original(latest, task)
        now = _now()
        if not _stale_enough(latest, now):
            return _same_or_original(latest, task)
        if _active_different_run_prerequisites(latest, now):
            return _same_or_original(latest, task)
        snapshot = _read_queue_snapshot(_redis_client())
        if not _looks_lost(latest, snapshot, now):
            return _same_or_original(latest, task)
    except Exception:
        _warn(f"confirming task {task.id}")
        return _same_or_original(latest, task)

    try:
        if _expire_lost(latest):
            return _latest_or(latest)
    except Exception:
        _warn(f"expiring task {latest.id}")
    return _latest_or(latest)


def _active_celery_tasks() -> list[Task]:
    if _data_api_backend():
        with task_jobs._database().transaction() as transaction:
            rows = transaction.query(
                "SELECT * FROM task_jobs WHERE status IN ('pending', 'processing')",
                {},
            )
        tasks = [task_manager._data_api_row_to_task(row) for row in rows]
    else:
        with Session(engine) as session:
            stmt = select(TaskJob).where(
                col(TaskJob.status).in_([TaskStatus.PENDING.value, TaskStatus.PROCESSING.value])
            )
            jobs = session.exec(stmt).all()
            tasks = [task_manager._job_to_task(job) for job in jobs]
    return [task for task in tasks if is_celery_task(task)]


def settle_lost_runs() -> int:
    """Settle every lost active Celery task in one pass with one confirmation wait."""
    try:
        tasks = _active_celery_tasks()
    except Exception:
        _warn("loading active tasks")
        return 0
    now = _now()
    stale = [task for task in tasks if _stale_enough(task, now)]
    if not stale:
        return 0
    try:
        client = _redis_client()
        snapshot = _read_queue_snapshot(client)
    except Exception:
        _warn("reading the broker")
        return 0

    candidates: list[Task] = []
    for task in stale:
        try:
            if _looks_lost(task, snapshot, now):
                candidates.append(task)
        except Exception:
            _warn(f"checking task {task.id}")
    if not candidates:
        return 0

    time.sleep(CONFIRM_DELAY_SECONDS)
    try:
        snapshot = _read_queue_snapshot(client)
    except Exception:
        _warn("confirming the broker")
        return 0

    settled = 0
    candidates.sort(key=lambda task: task.type is TaskType.NOTE_GENERATION)
    for task in candidates:
        try:
            latest = task_manager.get_task(task.id, strict=True)
            if latest is None or not is_celery_task(latest):
                continue
            now = _now()
            if not _stale_enough(latest, now):
                continue
            if _active_different_run_prerequisites(latest, now):
                continue
            if not _looks_lost(latest, snapshot, now):
                continue
            if _expire_lost(latest):
                settled += 1
        except Exception:
            _warn(f"settling task {task.id}")
    return settled
