"""Requesting a suggestion scan: row creation, in-flight reuse, limits and dispatch failures."""

from __future__ import annotations

import os
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from threading import Barrier

import pytest
from sqlalchemy.exc import OperationalError

from app.document_parsing.task_service import TaskStatus, TaskType, task_manager
from app.learning import knowledge_backend, suggestion_tasks
from app.learning.suggestion_tasks import NoteNotFoundError, ScanStatus, request_scan
from app.learning.suggestions import NoteScan, SuggestionState
from app.notes import note_store
from app.persistence.locking import named_lock
from app.shared.path_helper import UniversalFileHandler
from app.shared.user_paths import resolve_user_task_folder
from tests.cheatsheet.conftest import set_balance
from tests.learning.test_suggestion_store import settle, suggestion

pytestmark = pytest.mark.usefixtures("configured_platform_provider")

NOTE = "# Memory\n\n" + "Gradient descent reaches a minimum. " * 8


@pytest.fixture
def dispatched(monkeypatch) -> list[str]:
    sent: list[str] = []
    monkeypatch.setattr(suggestion_tasks, "dispatch_term_extraction", lambda *, task_id: sent.append(task_id))
    return sent


def test_opening_an_old_note_without_a_scan_row_is_idle_and_free(learner, dispatched):
    learner.put_note("old", NOTE)

    assert suggestion_tasks.suggestions_enabled(learner.clerk_user_id, "old")
    assert request_scan(learner.current_user, "old", changed=False).state == "idle"
    assert dispatched == []
    assert knowledge_backend.get_suggestion_store().scan(learner.clerk_user_id, "old") is None


def test_html_and_missing_notes_are_idle_and_missing_raise(learner, dispatched):
    path = os.path.join(resolve_user_task_folder(learner.username, "page"), "note.html")
    assert UniversalFileHandler.write_file(path, "<html>body</html>", require_s3_sync=True)

    assert request_scan(learner.current_user, "page", changed=True).state == "idle"
    with pytest.raises(NoteNotFoundError):
        request_scan(learner.current_user, "missing", changed=False)
    assert dispatched == []


def test_changed_starts_one_task_and_a_second_open_returns_it(learner, dispatched):
    learner.put_note("memory", NOTE)

    first = request_scan(learner.current_user, "memory", changed=True)
    second = request_scan(learner.current_user, "memory", changed=False)

    assert first.state == "running" and first.job_id
    assert second == first
    assert dispatched == [first.job_id]
    task = task_manager.get_task(first.job_id)
    assert task is not None and task.type is TaskType.TERM_EXTRACTION and task.short_id is None
    assert task.result["workflow"]["note_id"] == "memory"


def test_no_new_blocks_and_no_pending_is_idle_even_after_a_successful_scan(learner, dispatched):
    learner.put_note("memory", NOTE)
    task_id = request_scan(learner.current_user, "memory", changed=True).job_id
    assert task_id
    scan_store = knowledge_backend.get_suggestion_store()
    from app.learning.term_extraction import new_chunks, split_blocks

    blocks = split_blocks(NOTE)
    chunks = new_chunks(blocks, set())
    scan_store.settle(
        learner.clerk_user_id,
        "memory",
        seen={digest: {} for chunk in chunks for digest in chunk.digests},
        order=[block.digest for block in blocks],
        suggestions=[],
        point_aliases={},
        suggestion_aliases={},
    )
    task_manager.update_task_status(task_id, TaskStatus.COMPLETED)

    assert request_scan(learner.current_user, "memory", changed=False).state == "idle"
    assert dispatched == [task_id]


def test_reopening_after_the_failure_limit_reports_the_latest_term_extraction_error(learner, dispatched):
    learner.put_note("memory", NOTE)
    older = task_manager.create_task(
        task_type=TaskType.TERM_EXTRACTION,
        model="m",
        original_filename="older",
        clerk_user_id=learner.clerk_user_id,
        result={"workflow": {"note_id": "memory"}},
    )
    task_manager.update_task_status(older.id, TaskStatus.FAILED, error_message="first failure")
    other = task_manager.create_task(
        task_type=TaskType.TERM_EXTRACTION,
        model="m",
        original_filename="other",
        clerk_user_id=learner.clerk_user_id,
        result={"workflow": {"note_id": "another"}},
    )
    task_manager.update_task_status(other.id, TaskStatus.FAILED, error_message="other note failure")
    expected = "Term extraction failed for some passages: The model call failed: upstream 500"
    newer = task_manager.create_task(
        task_type=TaskType.TERM_EXTRACTION,
        model="m",
        original_filename="newer",
        clerk_user_id=learner.clerk_user_id,
        result={"workflow": {"note_id": "memory"}},
    )
    task_manager.update_task_status(newer.id, TaskStatus.FAILED, error_message=expected)
    store = knowledge_backend.get_suggestion_store()
    store.save_pending(learner.clerk_user_id, "memory", {"failures": 3})

    status = request_scan(learner.current_user, "memory", changed=False)

    assert status == ScanStatus("idle", error=expected)
    assert dispatched == []
    response = learner.client().post("/api/knowledge/notes/memory/suggestions", json={"changed": False})
    assert response.status_code == 200, response.text
    assert response.json() == {"state": "idle", "job_id": None, "error": expected}

    learner.put_note("fresh", NOTE)
    store.save_pending(learner.clerk_user_id, "fresh", {"failures": 3})
    assert request_scan(learner.current_user, "fresh", changed=False) == ScanStatus("idle")


def test_negative_balance_is_idle_and_keeps_the_scan_row_for_later(learner, dispatched):
    learner.put_note("memory", NOTE)
    set_balance(learner.clerk_user_id, -5)

    assert request_scan(learner.current_user, "memory", changed=True).state == "idle"
    assert dispatched == []
    assert knowledge_backend.get_suggestion_store().scan(learner.clerk_user_id, "memory") is not None

    set_balance(learner.clerk_user_id, 100.0)
    later = request_scan(learner.current_user, "memory", changed=False)
    assert later.state == "running" and dispatched == [later.job_id]


def test_many_waiting_suggestions_keep_a_new_scan_running(learner, dispatched):
    store = knowledge_backend.get_suggestion_store()
    items = [suggestion(learner.clerk_user_id, f"Term {index}") for index in range(1001)]
    settle(store, learner.clerk_user_id, *items)
    learner.put_note("memory", NOTE)

    status = request_scan(learner.current_user, "memory", changed=True)

    assert status.state == "running" and status.job_id
    assert dispatched == [status.job_id]
    waiting = store.list_suggestions(learner.clerk_user_id, state=SuggestionState.SUGGESTED)
    assert len(waiting) == len(items)
    assert {item.id for item in waiting} == {item.id for item in items}


def test_disabled_note_returns_off_without_task_or_model_lookup(learner, dispatched, monkeypatch):
    learner.put_note("memory", NOTE)
    store = knowledge_backend.get_suggestion_store()
    suggestion_tasks.disable_suggestions(learner.clerk_user_id, "memory")
    store.save_pending(learner.clerk_user_id, "memory", {"chunks": ["paid"]})
    before = store.scan(learner.clerk_user_id, "memory")

    def unexpected(*_args, **_kwargs):
        raise AssertionError("a disabled note must not look up tasks or choose a model")

    monkeypatch.setattr(suggestion_tasks, "_mark_changed", unexpected)
    monkeypatch.setattr(suggestion_tasks, "find_in_flight", unexpected)
    monkeypatch.setattr(suggestion_tasks, "_scan_model", unexpected)
    for changed in (False, True):
        assert request_scan(learner.current_user, "memory", changed=changed) == ScanStatus("off")

    assert dispatched == []
    assert store.scan(learner.clerk_user_id, "memory") == before
    tasks = task_manager.get_all_tasks(learner.clerk_user_id).values()
    assert [task for task in tasks if task.type is TaskType.TERM_EXTRACTION] == []


def test_note_store_triggers_keep_a_disabled_note_off(learner, dispatched):
    store = knowledge_backend.get_suggestion_store()
    suggestion_tasks.disable_suggestions(learner.clerk_user_id, "memory")
    learner.put_note("memory", NOTE)

    note_store.save_note(
        learner.username, "memory", NOTE + "\n\nEdited.", source="edit", file_name="note.md"
    )
    assert request_scan(learner.current_user, "memory", changed=False) == ScanStatus("off")

    note_store.save_note(
        learner.username, "memory", NOTE + "\n\nEnriched.", source="enrichment", file_name="note.md"
    )
    assert request_scan(learner.current_user, "memory", changed=False) == ScanStatus("off")

    current = note_store.read_current_note(learner.username, "memory")
    snapshot = next(
        version
        for version in note_store.list_snapshots(learner.username, "memory")
        if note_store.read_snapshot(learner.username, "memory", version.id).content != current.content
    )
    note_store.restore_snapshot(learner.username, "memory", snapshot.id)
    assert request_scan(learner.current_user, "memory", changed=False) == ScanStatus("off")

    assert store.scan(learner.clerk_user_id, "memory") == NoteScan(enabled=False)
    assert dispatched == []


def test_enable_starts_one_scan_and_missing_or_html_notes_are_untouched(learner, dispatched):
    learner.put_note("memory", NOTE)
    store = knowledge_backend.get_suggestion_store()
    suggestion_tasks.disable_suggestions(learner.clerk_user_id, "memory")

    first = request_scan(learner.current_user, "memory", changed=False, enable=True)
    second = request_scan(learner.current_user, "memory", changed=False, enable=True)

    assert first.state == "running" and first.job_id
    assert second == first
    assert dispatched == [first.job_id]
    assert suggestion_tasks.suggestions_enabled(learner.clerk_user_id, "memory")

    with pytest.raises(NoteNotFoundError):
        request_scan(learner.current_user, "missing", changed=False, enable=True)
    assert store.scan(learner.clerk_user_id, "missing") is None

    path = os.path.join(resolve_user_task_folder(learner.username, "page"), "note.html")
    assert UniversalFileHandler.write_file(path, "<html>body</html>", require_s3_sync=True)
    assert request_scan(learner.current_user, "page", changed=False, enable=True).state == "idle"
    assert store.scan(learner.clerk_user_id, "page") is None


def test_two_requests_at_once_create_one_task(learner, dispatched, monkeypatch):
    learner.put_note("memory", NOTE)
    both_checked = Barrier(2)
    resolve = suggestion_tasks.resolve_model_default

    def wait_for_the_other(*args, **kwargs):
        both_checked.wait(10)
        return resolve(*args, **kwargs)

    monkeypatch.setattr(suggestion_tasks, "resolve_model_default", wait_for_the_other)
    with ThreadPoolExecutor(2) as pool:
        answers = list(pool.map(lambda _: request_scan(learner.current_user, "memory", changed=True), range(2)))

    assert len(dispatched) == 1
    assert [answer.job_id for answer in answers] == dispatched * 2
    assert all(answer.state == "running" for answer in answers)


def test_rest_requires_changed_in_the_json_body(learner, dispatched):
    client = learner.client()
    assert client.post("/api/knowledge/notes/missing/suggestions", json={"changed": True}).status_code == 404
    learner.put_note("memory", NOTE)
    url = "/api/knowledge/notes/memory/suggestions"
    assert client.post(url, params={"changed": True}).status_code == 422
    assert client.post(url, json={}).status_code == 422
    assert client.post(url, json={"changed": False}).json()["state"] == "idle"
    assert dispatched == []
    response = client.post(url, json={"changed": True})
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["state"] == "running" and body["job_id"] == dispatched[0]


def test_rest_enable_true_requires_balance_and_keeps_the_switch(learner, dispatched):
    learner.put_note("memory", NOTE)
    store = knowledge_backend.get_suggestion_store()
    suggestion_tasks.disable_suggestions(learner.clerk_user_id, "memory")
    store.save_pending(learner.clerk_user_id, "memory", {"chunks": ["paid"]})
    before = store.scan(learner.clerk_user_id, "memory")
    set_balance(learner.clerk_user_id, -1)
    client = learner.client()
    url = "/api/knowledge/notes/memory/suggestions"

    refused = client.post(url, json={"changed": False, "enable": True})
    assert refused.status_code == 402, refused.text
    assert store.scan(learner.clerk_user_id, "memory") == before
    assert dispatched == []

    plain = client.post(url, json={"changed": False})
    assert plain.status_code == 200, plain.text
    assert plain.json() == {"state": "off", "job_id": None, "error": None}
    assert store.scan(learner.clerk_user_id, "memory") == before

    learner.put_note("fresh", NOTE)
    refused = client.post("/api/knowledge/notes/fresh/suggestions", json={"changed": False, "enable": True})
    assert refused.status_code == 402, refused.text
    assert store.scan(learner.clerk_user_id, "fresh") is None
    plain = client.post("/api/knowledge/notes/fresh/suggestions", json={"changed": False})
    assert plain.status_code == 200, plain.text
    assert plain.json() == {"state": "idle", "job_id": None, "error": None}


def test_a_dispatch_failure_during_generation_keeps_the_saved_note(learner, monkeypatch):
    def unreachable(*, task_id: str) -> None:
        raise RuntimeError("broker unavailable")

    monkeypatch.setattr(suggestion_tasks, "dispatch_term_extraction", unreachable)
    saved = note_store.save_note(
        learner.username, "generated", NOTE, source="generate", file_name="note.md"
    )

    assert saved.version == 1
    stored = note_store._read_note_content(learner.username, "generated", "note.md")
    assert stored == NOTE
    assert knowledge_backend.get_suggestion_store().scan(learner.clerk_user_id, "generated") is not None

    dispatched: list[str] = []
    monkeypatch.setattr(
        suggestion_tasks, "dispatch_term_extraction", lambda *, task_id: dispatched.append(task_id)
    )
    later = request_scan(learner.current_user, "generated", changed=False)
    assert later.state == "running" and dispatched == [later.job_id]


def test_outer_save_creates_the_scan_row_and_opening_dispatches(learner, dispatched):
    store = knowledge_backend.get_suggestion_store()
    with named_lock(f"outer-save-{uuid.uuid4()}"):
        note_store.save_note(learner.username, "one", NOTE, source="generate", file_name="note.md")
        assert store.scan(learner.clerk_user_id, "one") is not None
        assert dispatched == []
    assert dispatched == []
    status = request_scan(learner.current_user, "one", changed=False)
    assert status.state == "running" and dispatched == [status.job_id]


def test_editing_an_unscanned_old_note_marks_it_without_starting_a_scan(learner, dispatched):
    old = "# Memory\n\nOld notes written before suggestion scans existed."
    addition = "Gradient descent reaches a minimum along the negative gradient of the loss function, step by step."
    learner.put_note("memory", old)
    store = knowledge_backend.get_suggestion_store()
    assert store.scan(learner.clerk_user_id, "memory") is None

    saved = note_store.save_note(
        learner.username, "memory", old + "\n\n" + addition, source="edit", file_name="note.md"
    )

    assert saved.version >= 1
    assert dispatched == []
    assert store.scan(learner.clerk_user_id, "memory") is not None

    later = request_scan(learner.current_user, "memory", changed=False)
    assert later.state == "running" and dispatched == [later.job_id]


def test_an_edit_retries_the_scan_mark_once_when_the_first_attempt_fails(learner, dispatched, monkeypatch):
    content = "# Memory\n\n" + "Gradient descent reaches a minimum. " * 4
    attempts: list[str] = []
    original = suggestion_tasks.ensure_scan

    def flaky(user, task_id):
        attempts.append(task_id)
        if len(attempts) == 1:
            raise RuntimeError("transient failure")
        return original(user, task_id)

    monkeypatch.setattr(suggestion_tasks, "ensure_scan", flaky)
    saved = note_store.save_note(
        learner.username, "memory", content, source="edit", file_name="note.md"
    )

    assert saved.version >= 1
    assert attempts == ["memory", "memory"]
    assert knowledge_backend.get_suggestion_store().scan(learner.clerk_user_id, "memory") is not None
    later = request_scan(learner.current_user, "memory", changed=False)
    assert later.state == "running" and dispatched == [later.job_id]


def test_an_operational_error_queues_the_scan_mark_until_the_database_recovers(
    learner, dispatched, monkeypatch
):
    content = "# Memory\n\n" + "Gradient descent reaches a minimum. " * 4
    original = suggestion_tasks.ensure_scan
    failed: list[str] = []

    def unavailable(user, task_id):
        if not failed:
            failed.append(task_id)
            raise OperationalError("INSERT INTO knowledge_note_scans", {}, Exception("database unavailable"))
        return original(user, task_id)

    monkeypatch.setattr(suggestion_tasks, "ensure_scan", unavailable)
    saved = note_store.save_note(
        learner.username, "memory", content, source="edit", file_name="note.md"
    )

    assert saved.version >= 1
    store = knowledge_backend.get_suggestion_store()
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline and store.scan(learner.clerk_user_id, "memory") is None:
        time.sleep(0.05)
    assert store.scan(learner.clerk_user_id, "memory") is not None
    assert failed == ["memory"]


def test_a_failed_user_lookup_during_an_edit_is_retried_until_the_scan_row_exists(
    learner, dispatched, monkeypatch
):
    content = "# Memory\n\n" + "Gradient descent reaches a minimum. " * 4
    from app.document_parsing import helpers

    original = helpers.get_user_id_by_username
    attempts: list[str] = []

    def flaky(username):
        attempts.append(username)
        if len(attempts) == 1:
            raise OperationalError("SELECT users", {}, Exception("database unavailable"))
        return original(username)

    monkeypatch.setattr(helpers, "get_user_id_by_username", flaky)
    saved = note_store.save_note(
        learner.username, "memory", content, source="edit", file_name="note.md"
    )

    assert saved.version >= 1
    store = knowledge_backend.get_suggestion_store()
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline and store.scan(learner.clerk_user_id, "memory") is None:
        time.sleep(0.05)
    assert store.scan(learner.clerk_user_id, "memory") is not None
    assert attempts == [learner.username, learner.username]


def test_a_failed_scan_mark_does_not_fail_an_edit_save(learner, dispatched, monkeypatch):
    content = "# Memory\n\n" + "Gradient descent reaches a minimum. " * 4

    def broken(*args, **kwargs):
        raise RuntimeError("scan store unavailable")

    monkeypatch.setattr(suggestion_tasks, "ensure_scan", broken)
    saved = note_store.save_note(
        learner.username, "memory", content, source="edit", file_name="note.md"
    )

    assert saved.version >= 1
    assert note_store._read_note_content(learner.username, "memory", "note.md") == content
    assert knowledge_backend.get_suggestion_store().scan(learner.clerk_user_id, "memory") is None
    assert dispatched == []


def _age_task(task_id: str, *, created_ago: timedelta, updated_ago: timedelta) -> None:
    from sqlmodel import Session

    from app.core.db import engine
    from app.core.db_models import TaskJob

    now = datetime.now(UTC).replace(tzinfo=None)
    with Session(engine) as session:
        row = session.get(TaskJob, task_id)
        assert row is not None
        row.created_at = now - created_ago
        row.updated_at = now - updated_ago
        session.add(row)
        session.commit()


def _broker(monkeypatch):
    from app.document_parsing import run_liveness
    from tests.document_parsing.test_run_liveness import FakeRedis

    broker = FakeRedis()
    monkeypatch.setattr(run_liveness, "_redis_client", lambda: broker)
    monkeypatch.setattr(
        run_liveness,
        "_postgres_started_at",
        lambda: datetime.now(UTC) - timedelta(hours=1),
    )
    monkeypatch.setattr(run_liveness, "CONFIRM_DELAY_SECONDS", 0.01)
    return broker


def test_a_lost_celery_scan_times_out_and_a_new_scan_starts(learner, dispatched, monkeypatch):
    from app.document_parsing import run_liveness

    learner.put_note("memory", NOTE)
    first = request_scan(learner.current_user, "memory", changed=True)
    assert first.job_id is not None
    task_manager.update_task_status(
        first.job_id,
        TaskStatus.PROCESSING,
        result={"execution": {"backend": "celery", "run_id": "scan-lost"}},
    )
    _age_task(first.job_id, created_ago=timedelta(minutes=5), updated_ago=timedelta(minutes=5))
    _broker(monkeypatch)

    again = request_scan(learner.current_user, "memory", changed=False)

    assert again.state == "running" and again.job_id not in (None, first.job_id)
    assert dispatched == [first.job_id, again.job_id]
    lost = task_manager.get_task(first.job_id)
    assert lost.status == TaskStatus.TIMED_OUT
    assert lost.error_message == run_liveness.LOST_RUN_MESSAGE


def test_a_queued_celery_scan_stays_while_queued_and_expires_outside_the_recovery_window(
    learner, dispatched, monkeypatch
):
    learner.put_note("memory", NOTE)
    task_id = request_scan(learner.current_user, "memory", changed=True).job_id
    assert task_id is not None
    task_manager.update_task_status(
        task_id,
        TaskStatus.PENDING,
        result={"execution": {"backend": "celery", "run_id": "scan-queued"}},
    )
    broker = _broker(monkeypatch)
    broker.queue("scan-queued", "default_queue")
    _age_task(task_id, created_ago=timedelta(hours=2), updated_ago=timedelta(hours=2))

    still_queued = suggestion_tasks.expire_lost(task_manager.get_task(task_id))

    assert still_queued.status is TaskStatus.PENDING
    assert still_queued.error_message is None
    assert task_manager.get_task(task_id).status is TaskStatus.PENDING

    _age_task(task_id, created_ago=timedelta(hours=25), updated_ago=timedelta(hours=23))
    assert suggestion_tasks.expire_lost(task_manager.get_task(task_id)).status is TaskStatus.TIMED_OUT
    expired = task_manager.get_task(task_id)
    assert expired.error_message == suggestion_tasks.LOST_MESSAGE

