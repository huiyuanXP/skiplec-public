"""Duplicate-guard and lost-worker behaviour of ``start_generation``.

The task row is shared by concurrent requests, a Celery task whose message is still queued
keeps blocking, and a lost Celery task is timed out before a replacement starts.
"""

from __future__ import annotations

import json
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone

import pytest
from sqlmodel import Session

from app.cheatsheet import job, tasks
from app.cheatsheet.artifacts import SheetArtifacts, SheetMeta
from app.cheatsheet.service import Scope, ScopeType
from app.core.db import engine
from app.core.db_models import TaskJob
from app.document_parsing import execution, run_liveness
from app.document_parsing.task_service import TaskStatus, TaskType, task_manager

pytestmark = pytest.mark.usefixtures("configured_platform_provider")

NOTE = "# Memory\n\nThe TLB caches address translations.\n"
MODEL = "gpt-6-luna"


class FakeRedis:
    """The broker structures ``run_liveness`` reads."""

    def __init__(self) -> None:
        self.lists: dict[str, list[str]] = {}
        self.hashes: dict[str, dict[str, str]] = {}
        self.zsets: dict[str, dict[str, float]] = {}

    def lrange(self, key, start, stop):
        return list(self.lists.get(key, []))

    def hgetall(self, key):
        return dict(self.hashes.get(key, {}))

    def zrange(self, key, start, stop, withscores=False):
        items = sorted(self.zsets.get(key, {}).items(), key=lambda item: item[1])
        return items if withscores else [name for name, _score in items]

    def queue(self, run_id: str, queue: str = "default_queue") -> None:
        message = {"headers": {"id": run_id}, "properties": {"delivery_tag": f"tag-{run_id}"}}
        self.lists.setdefault(queue, []).append(json.dumps(message))


def _age(task_id: str, age: timedelta) -> None:
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    with Session(engine) as session:
        row = session.get(TaskJob, task_id)
        assert row is not None
        row.created_at = now - age
        row.updated_at = now - age
        session.add(row)
        session.commit()


@pytest.fixture
def broker(monkeypatch) -> FakeRedis:
    fake = FakeRedis()
    monkeypatch.setattr(run_liveness, "_redis_client", lambda: fake)
    monkeypatch.setattr(
        run_liveness, "_postgres_started_at", lambda: datetime.now(timezone.utc) - timedelta(hours=1)
    )
    monkeypatch.setattr(run_liveness, "CONFIRM_DELAY_SECONDS", 0.01)
    return fake


@pytest.fixture
def celery_dispatch(monkeypatch) -> list[str]:
    sent: list[str] = []

    def dispatch(*, task_id: str) -> None:
        execution.start_run("celery", task_id)
        sent.append(task_id)

    monkeypatch.setattr(tasks, "dispatch_cheatsheet_generation", dispatch)
    return sent


def _start(learner, provider: str = "builtin"):
    return tasks.start_generation(
        learner.clerk_user_id, Scope(ScopeType.NOTE, "task-one"), model=MODEL, provider=provider
    )


def test_two_simultaneous_requests_share_one_task_one_call_and_one_sheet(learner, provider, monkeypatch):
    learner.put_note("task-one", NOTE)
    sent: list[str] = []
    real_create = task_manager.create_task

    def slow_create(**kwargs):
        # Keeps the window between the in-flight lookup and the insert open for the second caller.
        time.sleep(0.2)
        return real_create(**kwargs)

    monkeypatch.setattr(task_manager, "create_task", slow_create)
    monkeypatch.setattr(tasks, "dispatch_cheatsheet_generation", lambda *, task_id: sent.append(task_id))
    barrier = threading.Barrier(2)

    def request():
        barrier.wait()
        return _start(learner)

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda _: request(), range(2)))

    assert len({result.task_id for result in results}) == 1
    assert sorted(result.existing for result in results) == [False, True]
    assert sent == [results[0].task_id]

    job.run_cheatsheet_generation(results[0].task_id)

    assert len(provider.calls) == 1
    assert len(SheetArtifacts(learner.username).recent()) == 1


def test_a_queued_task_still_in_the_queue_is_returned_after_33_minutes(learner, broker, celery_dispatch):
    learner.put_note("task-one", NOTE)
    first = _start(learner)
    task = task_manager.get_task(first.task_id)
    assert task is not None and task.result is not None
    broker.queue(task.result["execution"]["run_id"])
    _age(first.task_id, timedelta(minutes=33))

    second = _start(learner)

    assert second.task_id == first.task_id and second.existing is True
    assert celery_dispatch == [first.task_id]


def test_a_lost_task_is_timed_out_and_replaced_and_its_late_message_calls_nothing(
    learner, provider, broker, celery_dispatch
):
    learner.put_note("task-one", NOTE)
    first = _start(learner)
    _age(first.task_id, timedelta(minutes=5))

    second = _start(learner)

    assert second.task_id != first.task_id and second.existing is False
    old = task_manager.get_task(first.task_id)
    assert old is not None and old.status is TaskStatus.TIMED_OUT
    assert celery_dispatch == [first.task_id, second.task_id]

    job.run_cheatsheet_generation(first.task_id)

    assert provider.calls == []
    assert task_manager.get_task(first.task_id).status is TaskStatus.TIMED_OUT
    assert SheetArtifacts(learner.username).recent() == []


def test_the_same_model_on_two_endpoints_gets_two_tasks(learner, celery_dispatch):
    first = _start(learner, provider="endpoint-a")
    second = _start(learner, provider="endpoint-b")

    assert first.task_id != second.task_id and first.existing is False and second.existing is False
    assert celery_dispatch == [first.task_id, second.task_id]


SHEET_ID = "20261210T090000-abcdef"


def _paid_reply() -> dict:
    meta = SheetMeta(
        id=SHEET_ID,
        scope_type="note",
        scope_id="task-one",
        title="Memory sheet",
        model=MODEL,
        created_at=datetime.now(timezone.utc).isoformat(),
        total_tokens=20_000,
        note_count=1,
        point_count=0,
        omitted_points=0,
        personalized=False,
        sources_truncated=False,
    )
    return {
        "meta": {
            "id": meta.id,
            "scope_type": meta.scope_type,
            "scope_id": meta.scope_id,
            "title": meta.title,
            "model": meta.model,
            "created_at": meta.created_at,
            "total_tokens": meta.total_tokens,
            "note_count": meta.note_count,
            "point_count": meta.point_count,
            "omitted_points": meta.omitted_points,
            "personalized": meta.personalized,
            "sources_truncated": meta.sources_truncated,
        },
        "markdown": "# Paid sheet\n\nBody",
    }


def _ended_task(learner, status: TaskStatus) -> str:
    task = task_manager.create_task(
        task_type=TaskType.CHEATSHEET_GENERATION,
        model=MODEL,
        original_filename="Cheat sheet",
        clerk_user_id=learner.clerk_user_id,
        result={
            "workflow": {
                "scope_type": "note",
                "scope_id": "task-one",
                "model": MODEL,
                "provider": "builtin",
                "sheet_id": SHEET_ID,
            },
            "paid_reply": _paid_reply(),
        },
    )
    assert task_manager.update_task_status(task.id, status)
    return task.id


def test_a_timed_out_task_carries_its_paid_reply_to_the_next_generation(learner, celery_dispatch):
    _ended_task(learner, TaskStatus.TIMED_OUT)

    started = _start(learner)

    task = task_manager.get_task(started.task_id)
    assert task is not None
    assert task.result["workflow"]["sheet_id"] == SHEET_ID
    assert task.result["paid_reply"]["markdown"] == "# Paid sheet\n\nBody"


def test_a_cancelled_task_starts_a_fresh_sheet(learner, celery_dispatch):
    _ended_task(learner, TaskStatus.CANCELLED)

    started = _start(learner)

    task = task_manager.get_task(started.task_id)
    assert task is not None
    assert task.result["workflow"]["sheet_id"] != SHEET_ID
    assert "paid_reply" not in task.result
