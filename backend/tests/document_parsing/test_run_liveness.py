"""Lost Celery runs are timed out as soon as no worker holds them and no queue carries them."""

from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone

import pytest
import redis
from sqlmodel import Session

from app.core.db import engine
from app.core.db_models import TaskJob
from app.document_parsing import run_liveness
from app.document_parsing.task_service import TaskStatus, TaskType, task_manager
from app.persistence import locking
from tests.conftest import UNIFIED_TEST_USER_CLERK_ID


class FakeRedis:
    """The broker commands run_liveness reads; lists, unacked hash and delivery scores."""

    def __init__(self):
        self.lists: dict[str, list[str]] = {}
        self.hashes: dict[str, dict[str, str]] = {}
        self.zsets: dict[str, dict[str, float]] = {}
        self.error: Exception | None = None

    def lrange(self, key, start, stop):
        self._check()
        return list(self.lists.get(key, []))

    def hgetall(self, key):
        self._check()
        return dict(self.hashes.get(key, {}))

    def zrange(self, key, start, stop, withscores=False):
        self._check()
        items = sorted(self.zsets.get(key, {}).items(), key=lambda item: item[1])
        return items if withscores else [name for name, _score in items]

    def queue(self, task_id: str, queue: str = "default_queue") -> None:
        message = {"headers": {"id": task_id}, "properties": {"delivery_tag": f"tag-{task_id}"}}
        self.lists.setdefault(queue, []).append(json.dumps(message))

    def unacked(self, task_id: str, *, delivered_at: float) -> None:
        delivery_tag = f"tag-{task_id}"
        message = {"headers": {"id": task_id}, "properties": {"delivery_tag": delivery_tag}}
        self.hashes.setdefault("unacked", {})[delivery_tag] = json.dumps([message, "exchange", "key"])
        self.zsets.setdefault("unacked_index", {})[delivery_tag] = delivered_at

    def _check(self) -> None:
        if self.error is not None:
            raise self.error


def _now() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def _age_task(task_id: str, age: timedelta) -> None:
    with Session(engine) as session:
        job = session.get(TaskJob, task_id)
        assert job is not None
        job.updated_at = _now() - age
        session.add(job)
        session.commit()


@pytest.fixture
def make_task():
    created: list[str] = []

    def _make(
        *,
        task_type: TaskType = TaskType.RECORDING,
        status: TaskStatus = TaskStatus.PENDING,
        run_id: str | None = "run-1",
        age: timedelta = timedelta(seconds=90),
        workflow: dict | None = None,
    ):
        task = task_manager.create_task(
            task_type=task_type,
            model="gpt-4",
            original_filename="lecture.mp4",
            clerk_user_id=UNIFIED_TEST_USER_CLERK_ID,
            short_id="folder",
        )
        created.append(task.id)
        result = {}
        if run_id is not None:
            result["execution"] = {"backend": "celery", "run_id": run_id}
        if workflow is not None:
            result["workflow"] = workflow
        task_manager.update_task_status(task.id, status, result=result or None)
        _age_task(task.id, age)
        return task.id

    yield _make
    with Session(engine) as session:
        for task_id in created:
            job = session.get(TaskJob, task_id)
            if job:
                session.delete(job)
        session.commit()


@pytest.fixture(autouse=True)
def old_database(monkeypatch):
    monkeypatch.setattr(
        run_liveness,
        "_postgres_started_at",
        lambda: datetime.now(timezone.utc) - timedelta(hours=1),
    )
    monkeypatch.setattr(run_liveness, "CONFIRM_DELAY_SECONDS", 0.01)


def _stored(task_id: str):
    return task_manager.get_task(task_id)


def test_a_queued_task_stays_pending_after_a_day(make_task, monkeypatch):
    task_id = make_task(run_id="run-queued", age=timedelta(hours=25))
    broker = FakeRedis()
    broker.queue("run-queued", "default_queue")
    monkeypatch.setattr(run_liveness, "_redis_client", lambda: broker)

    settled = run_liveness.settle_lost_run(_stored(task_id))

    assert settled.status == TaskStatus.PENDING
    assert settled.error_message is None
    assert _stored(task_id).status == TaskStatus.PENDING


def test_a_queued_task_on_the_video_queue_stays_pending(make_task, monkeypatch):
    task_id = make_task(run_id="run-video", age=timedelta(hours=25))
    broker = FakeRedis()
    broker.queue("run-video", "video_queue")
    monkeypatch.setattr(run_liveness, "_redis_client", lambda: broker)

    settled = run_liveness.settle_lost_run(_stored(task_id))

    assert settled.status == TaskStatus.PENDING


def test_a_running_task_holding_its_lock_stays_processing(make_task, monkeypatch):
    task_id = make_task(run_id="run-busy", status=TaskStatus.PROCESSING, age=timedelta(hours=2))
    broker = FakeRedis()
    broker.unacked("run-busy", delivered_at=_now().timestamp() - 7200)
    monkeypatch.setattr(run_liveness, "_redis_client", lambda: broker)

    with locking.held_lock("task-run:run-busy"):
        settled = run_liveness.settle_lost_run(_stored(task_id))

    assert settled.status == TaskStatus.PROCESSING
    assert _stored(task_id).status == TaskStatus.PROCESSING


def test_a_killed_worker_with_a_stale_unacked_message_times_out(make_task, monkeypatch):
    task_id = make_task(run_id="run-killed", status=TaskStatus.PROCESSING, age=timedelta(minutes=5))
    broker = FakeRedis()
    broker.unacked("run-killed", delivered_at=_now().timestamp() - 300)
    monkeypatch.setattr(run_liveness, "_redis_client", lambda: broker)

    settled = run_liveness.settle_lost_run(_stored(task_id))

    assert settled.status == TaskStatus.TIMED_OUT
    assert settled.error_message == run_liveness.LOST_RUN_MESSAGE
    assert _stored(task_id).status == TaskStatus.TIMED_OUT


def test_a_task_whose_redis_was_emptied_by_a_restart_times_out(make_task, monkeypatch):
    task_id = make_task(run_id="run-restart", age=timedelta(minutes=5))
    broker = FakeRedis()
    monkeypatch.setattr(run_liveness, "_redis_client", lambda: broker)

    settled = run_liveness.settle_lost_run(_stored(task_id))

    assert settled.status == TaskStatus.TIMED_OUT


def test_a_recent_progress_write_keeps_the_task(make_task, monkeypatch):
    task_id = make_task(run_id="run-fresh", age=timedelta(seconds=10))
    broker = FakeRedis()
    monkeypatch.setattr(run_liveness, "_redis_client", lambda: broker)

    settled = run_liveness.settle_lost_run(_stored(task_id))

    assert settled.status == TaskStatus.PENDING


def test_an_unreachable_broker_leaves_the_task_alone(make_task, monkeypatch):
    task_id = make_task(run_id="run-broker-down", status=TaskStatus.PROCESSING, age=timedelta(minutes=5))
    broker = FakeRedis()
    broker.error = redis.ConnectionError("redis unavailable")
    monkeypatch.setattr(run_liveness, "_redis_client", lambda: broker)
    warnings: list[str] = []
    monkeypatch.setattr(
        run_liveness.logger,
        "warning",
        lambda message, *args, **kwargs: warnings.append(message % args if args else message),
    )

    settled = run_liveness.settle_lost_run(_stored(task_id))

    assert settled.status == TaskStatus.PROCESSING
    assert _stored(task_id).status == TaskStatus.PROCESSING
    assert any("settle lost" in warning.lower() for warning in warnings)


def test_a_database_that_just_restarted_keeps_the_task(make_task, monkeypatch):
    task_id = make_task(run_id="run-db-restart", status=TaskStatus.PROCESSING, age=timedelta(minutes=5))
    broker = FakeRedis()
    monkeypatch.setattr(run_liveness, "_redis_client", lambda: broker)
    monkeypatch.setattr(
        run_liveness,
        "_postgres_started_at",
        lambda: datetime.now(timezone.utc) - timedelta(seconds=10),
    )

    settled = run_liveness.settle_lost_run(_stored(task_id))

    assert settled.status == TaskStatus.PROCESSING


def test_a_chord_waiting_note_stays_pending_while_its_prerequisite_runs(make_task, monkeypatch):
    slides_id = make_task(
        task_type=TaskType.SLIDES,
        run_id="slides-run",
        status=TaskStatus.PROCESSING,
        age=timedelta(minutes=5),
    )
    recording_id = make_task(
        task_type=TaskType.RECORDING,
        run_id="recording-run",
        status=TaskStatus.COMPLETED,
        age=timedelta(minutes=5),
    )
    note_id = make_task(
        task_type=TaskType.NOTE_GENERATION,
        run_id="note-run",
        age=timedelta(minutes=5),
        workflow={
            "task_folder": "folder",
            "slides_task_id": slides_id,
            "recording_task_id": recording_id,
            "note_task_id": "note-task-placeholder",
        },
    )
    broker = FakeRedis()
    broker.queue("slides-run", "default_queue")
    monkeypatch.setattr(run_liveness, "_redis_client", lambda: broker)

    settled = run_liveness.settle_lost_run(_stored(note_id))

    assert settled.status == TaskStatus.PENDING
    assert _stored(slides_id).status == TaskStatus.PROCESSING


def test_a_chord_note_times_out_after_its_prerequisites_are_settled_lost(make_task, monkeypatch):
    slides_id = make_task(
        task_type=TaskType.SLIDES,
        run_id="slides-lost",
        status=TaskStatus.PROCESSING,
        age=timedelta(minutes=5),
    )
    recording_id = make_task(
        task_type=TaskType.RECORDING,
        run_id="recording-lost",
        status=TaskStatus.PROCESSING,
        age=timedelta(minutes=5),
    )
    note_id = make_task(
        task_type=TaskType.NOTE_GENERATION,
        run_id="note-lost",
        age=timedelta(minutes=5),
        workflow={
            "task_folder": "folder",
            "slides_task_id": slides_id,
            "recording_task_id": recording_id,
            "note_task_id": "note-task-placeholder",
        },
    )
    broker = FakeRedis()
    monkeypatch.setattr(run_liveness, "_redis_client", lambda: broker)

    settled = run_liveness.settle_lost_run(_stored(note_id))

    assert settled.status == TaskStatus.TIMED_OUT
    assert _stored(slides_id).status == TaskStatus.TIMED_OUT
    assert _stored(recording_id).status == TaskStatus.TIMED_OUT


def _chord_note(make_task, *, slides_age: timedelta, recording_age: timedelta):
    slides_id = make_task(
        task_type=TaskType.SLIDES,
        run_id="slides-run",
        status=TaskStatus.COMPLETED,
        age=slides_age,
    )
    recording_id = make_task(
        task_type=TaskType.RECORDING,
        run_id="recording-run",
        status=TaskStatus.COMPLETED,
        age=recording_age,
    )
    note_id = make_task(
        task_type=TaskType.NOTE_GENERATION,
        run_id="note-run",
        age=timedelta(minutes=5),
        workflow={
            "task_folder": "folder",
            "slides_task_id": slides_id,
            "recording_task_id": recording_id,
            "note_task_id": "note-task-placeholder",
        },
    )
    return slides_id, recording_id, note_id


def test_a_chord_note_stays_pending_while_a_completed_prerequisite_holds_its_lock(make_task, monkeypatch):
    slides_id, recording_id, note_id = _chord_note(
        make_task, slides_age=timedelta(minutes=5), recording_age=timedelta(minutes=5)
    )
    broker = FakeRedis()
    monkeypatch.setattr(run_liveness, "_redis_client", lambda: broker)

    with locking.held_lock("task-run:slides-run"):
        settled = run_liveness.settle_lost_run(_stored(note_id))

    assert settled.status == TaskStatus.PENDING
    assert _stored(note_id).status == TaskStatus.PENDING
    assert _stored(slides_id).status == TaskStatus.COMPLETED
    assert _stored(recording_id).status == TaskStatus.COMPLETED


def test_settle_lost_runs_keeps_a_chord_note_while_a_completed_prerequisite_holds_its_lock(make_task, monkeypatch):
    slides_id, recording_id, note_id = _chord_note(
        make_task, slides_age=timedelta(minutes=5), recording_age=timedelta(minutes=5)
    )
    broker = FakeRedis()
    monkeypatch.setattr(run_liveness, "_redis_client", lambda: broker)

    with locking.held_lock("task-run:slides-run"):
        run_liveness.settle_lost_runs()

    assert _stored(note_id).status == TaskStatus.PENDING
    assert _stored(slides_id).status == TaskStatus.COMPLETED
    assert _stored(recording_id).status == TaskStatus.COMPLETED


def test_a_chord_note_waits_out_the_grace_after_its_prerequisite_completes(make_task, monkeypatch):
    slides_id, recording_id, note_id = _chord_note(
        make_task, slides_age=timedelta(seconds=10), recording_age=timedelta(seconds=10)
    )
    broker = FakeRedis()
    monkeypatch.setattr(run_liveness, "_redis_client", lambda: broker)

    assert run_liveness.settle_lost_run(_stored(note_id)).status == TaskStatus.PENDING

    _age_task(slides_id, timedelta(seconds=61))
    _age_task(recording_id, timedelta(seconds=61))
    assert run_liveness.settle_lost_run(_stored(note_id)).status == TaskStatus.TIMED_OUT


def test_a_chord_note_times_out_after_a_completed_prerequisite_releases_its_lock(make_task, monkeypatch):
    slides_id, recording_id, note_id = _chord_note(
        make_task, slides_age=timedelta(minutes=5), recording_age=timedelta(minutes=5)
    )
    broker = FakeRedis()
    monkeypatch.setattr(run_liveness, "_redis_client", lambda: broker)

    settled = run_liveness.settle_lost_run(_stored(note_id))

    assert settled.status == TaskStatus.TIMED_OUT
    assert settled.error_message == run_liveness.LOST_RUN_MESSAGE
    assert _stored(slides_id).status == TaskStatus.COMPLETED
    assert _stored(recording_id).status == TaskStatus.COMPLETED


def test_settle_lost_runs_times_out_a_chord_note_after_its_prerequisites_release_the_lock(make_task, monkeypatch):
    slides_id, recording_id, note_id = _chord_note(
        make_task, slides_age=timedelta(minutes=5), recording_age=timedelta(minutes=5)
    )
    broker = FakeRedis()
    monkeypatch.setattr(run_liveness, "_redis_client", lambda: broker)

    run_liveness.settle_lost_runs()

    assert _stored(note_id).status == TaskStatus.TIMED_OUT
    assert _stored(slides_id).status == TaskStatus.COMPLETED
    assert _stored(recording_id).status == TaskStatus.COMPLETED


def test_expiring_a_lost_paper_parse_task_passes_the_grace_and_lost_message(make_task, monkeypatch):
    from app.paper_reader import parse_job

    task_id = make_task(
        task_type=TaskType.PAPER_PARSE,
        run_id="paper-lost",
        status=TaskStatus.PROCESSING,
        age=timedelta(minutes=5),
    )
    calls: list[tuple[str, dict]] = []

    def fake_timeout(paper_task_id: str, **kwargs) -> bool:
        calls.append((paper_task_id, kwargs))
        return task_manager.update_task_status(
            paper_task_id,
            TaskStatus.TIMED_OUT,
            error_message=kwargs.get("error_message", "Task timed out"),
        )

    monkeypatch.setattr(parse_job, "timeout_paper_parse_task", fake_timeout)
    broker = FakeRedis()
    monkeypatch.setattr(run_liveness, "_redis_client", lambda: broker)

    settled = run_liveness.settle_lost_run(_stored(task_id))

    assert settled.status == TaskStatus.TIMED_OUT
    assert calls == [
        (task_id, {"idle": run_liveness.RUN_START_GRACE, "error_message": run_liveness.LOST_RUN_MESSAGE})
    ]


def test_settle_lost_runs_settles_only_the_lost_tasks(make_task, monkeypatch):
    lost_id = make_task(run_id="batch-lost", status=TaskStatus.PROCESSING, age=timedelta(minutes=5))
    queued_id = make_task(run_id="batch-queued", age=timedelta(hours=25))
    broker = FakeRedis()
    broker.queue("batch-queued", "default_queue")
    monkeypatch.setattr(run_liveness, "_redis_client", lambda: broker)

    settled_count = run_liveness.settle_lost_runs()

    assert settled_count >= 1
    assert _stored(lost_id).status == TaskStatus.TIMED_OUT
    assert _stored(queued_id).status == TaskStatus.PENDING

