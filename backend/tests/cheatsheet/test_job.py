"""The cheat-sheet worker: task row in, stored sheet out, on real storage and database.

The project's LLM entry (`gpt_handler.generate_response`) is the only replaced boundary, so
the same job body runs here that Celery, ECS one-off containers and Lambda invoke.
"""

from __future__ import annotations

from datetime import datetime, timezone

import pytest

from app.cheatsheet import job, tasks
from app.cheatsheet.artifacts import SheetArtifacts, SheetMeta
from app.cheatsheet.service import Scope, ScopeType
from app.document_parsing.task_service import TaskStatus, TaskType, task_manager
from app.shared.path_helper import UniversalFileHandler
from tests.cheatsheet.conftest import set_balance

pytestmark = pytest.mark.usefixtures("configured_platform_provider")

NOTE = "# Memory\n\nThe TLB caches address translations.\n"
MODEL = "gpt-6-luna"


@pytest.fixture(autouse=True)
def dispatched(monkeypatch) -> list[str]:
    """The runtime facade is replaced; tests run the job body directly."""
    sent: list[str] = []
    monkeypatch.setattr(tasks, "dispatch_cheatsheet_generation", lambda *, task_id: sent.append(task_id))
    return sent


def queue(learner, scope_type: ScopeType = ScopeType.NOTE, scope_id: str = "task-one") -> str:
    started = tasks.start_generation(learner.clerk_user_id, Scope(scope_type, scope_id), model=MODEL, provider="builtin")
    return started.task_id


def queue_with_sheet_id(learner, sheet_id: str, scope_id: str = "task-one") -> str:
    task = task_manager.create_task(
        task_type=TaskType.CHEATSHEET_GENERATION,
        model=MODEL,
        original_filename="Cheat sheet",
        clerk_user_id=learner.clerk_user_id,
        result={
            "workflow": {
                "scope_type": "note",
                "scope_id": scope_id,
                "model": MODEL,
                "provider": "builtin",
                "sheet_id": sheet_id,
            }
        },
    )
    return task.id


def sheet_meta(sheet_id: str, scope_id: str = "task-one") -> SheetMeta:
    return SheetMeta(
        id=sheet_id,
        scope_type="note",
        scope_id=scope_id,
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


def task_of(task_id: str):
    task = task_manager.get_task(task_id)
    assert task is not None
    return task


def test_a_provider_failure_marks_the_task_failed_and_stores_nothing(learner, provider):
    learner.put_note("task-one", NOTE)
    provider.response = {"error": "Error code: 500 - upstream down"}
    task_id = queue(learner)

    job.run_cheatsheet_generation(task_id)

    task = task_of(task_id)
    assert task.status is TaskStatus.FAILED
    assert "upstream down" in (task.error_message or "")
    assert SheetArtifacts(learner.username).recent() == []


def test_a_course_whose_notes_hold_no_text_fails_without_a_model_call(learner, provider):
    course_id = learner.course_with_notes("Empty course")
    task_id = queue(learner, ScopeType.COURSE, course_id)

    job.run_cheatsheet_generation(task_id)

    task = task_of(task_id)
    assert task.status is TaskStatus.FAILED
    assert "no note text" in (task.error_message or "")
    assert provider.calls == []


def test_a_balance_overdrawn_after_queueing_fails_the_task_before_the_model_is_reached(learner, monkeypatch):
    """The gateway refuses the call, and the task carries the reason."""
    learner.put_note("task-one", NOTE)
    task_id = tasks.start_generation(
        learner.clerk_user_id, Scope(ScopeType.NOTE, "task-one"), model=MODEL, provider="builtin"
    ).task_id
    upstream: list[str] = []
    for name in ("openai_chat_complete", "openai_responses_complete"):
        monkeypatch.setattr(f"app.gateway.core.protocols.{name}", lambda *_a, _name=name, **_k: upstream.append(_name))
    monkeypatch.setattr("app.gateway.endpoints.validate_provider_base_url", lambda *_a, **_k: None)
    set_balance(learner.clerk_user_id, -5)

    job.run_cheatsheet_generation(task_id)

    task = task_of(task_id)
    assert task.status is TaskStatus.FAILED
    assert "Insufficient token balance" in (task.error_message or "")
    assert upstream == []
    assert SheetArtifacts(learner.username).recent() == []


def test_a_finished_task_is_not_run_again(learner, provider):
    learner.put_note("task-one", NOTE)
    task_id = queue(learner)
    job.run_cheatsheet_generation(task_id)
    job.run_cheatsheet_generation(task_id)

    assert len(provider.calls) == 1
    assert len(SheetArtifacts(learner.username).recent()) == 1


def test_a_task_of_another_type_is_refused(learner):
    other = task_manager.create_task(
        task_type=TaskType.NOTE_ENRICHMENT, model=MODEL, original_filename="x", clerk_user_id=learner.clerk_user_id
    )

    with pytest.raises(RuntimeError, match="not a cheat sheet task"):
        job.run_cheatsheet_generation(other.id)


def test_the_worker_serves_the_task_owners_notes_only(learner, other_learner, provider):
    other_learner.put_note("their-task", NOTE)
    task_id = queue(learner, ScopeType.NOTE, "their-task")

    job.run_cheatsheet_generation(task_id)

    assert task_of(task_id).status is TaskStatus.FAILED
    assert provider.calls == []
    assert SheetArtifacts(other_learner.username).recent() == []


def test_a_task_cancelled_while_the_model_runs_stores_nothing(learner, provider):
    learner.put_note("task-one", NOTE)
    task_id = queue(learner)
    original = provider.__class__.__call__

    def cancel_during_the_call(self, **kwargs):
        task_manager.update_task_status(task_id, TaskStatus.CANCELLED)
        return original(self, **kwargs)

    provider.__class__.__call__ = cancel_during_the_call  # type: ignore[method-assign]
    try:
        job.run_cheatsheet_generation(task_id)
    finally:
        provider.__class__.__call__ = original  # type: ignore[method-assign]

    assert task_of(task_id).status is TaskStatus.CANCELLED
    assert SheetArtifacts(learner.username).recent() == []


def test_an_unreadable_note_fails_without_a_model_call(learner, provider, failing_storage):
    learner.put_note("task-one", NOTE)
    task_id = queue(learner)

    with failing_storage("GetObject", "tasks/task-one/note.md"):
        job.run_cheatsheet_generation(task_id)

    task = task_of(task_id)
    assert task.status is TaskStatus.FAILED
    assert "storage is temporarily unavailable" in (task.error_message or "")
    assert provider.calls == []


def test_a_failed_sheet_upload_fails_the_task_and_redelivery_calls_nothing(learner, provider, failing_storage):
    learner.put_note("task-one", NOTE)
    task_id = queue(learner)

    with failing_storage("PutObject", ".md"):
        job.run_cheatsheet_generation(task_id)
    job.run_cheatsheet_generation(task_id)

    assert task_of(task_id).status is TaskStatus.FAILED
    assert len(provider.calls) == 1
    assert SheetArtifacts(learner.username).recent() == []


def test_redelivery_after_the_sheet_is_stored_completes_without_another_call(learner, provider, monkeypatch):
    learner.put_note("task-one", NOTE)
    task_id = queue(learner)
    real_update = task_manager.update_task_status

    def stop_before_completion(tid, status, **kwargs):
        if status is TaskStatus.COMPLETED:
            raise RuntimeError("worker stopped before marking the task completed")
        return real_update(tid, status, **kwargs)

    monkeypatch.setattr(task_manager, "update_task_status", stop_before_completion)
    with pytest.raises(RuntimeError, match="worker stopped"):
        job.run_cheatsheet_generation(task_id)
    assert task_of(task_id).status is TaskStatus.PROCESSING
    monkeypatch.setattr(task_manager, "update_task_status", real_update)

    job.run_cheatsheet_generation(task_id)

    task = task_of(task_id)
    assert task.status is TaskStatus.COMPLETED
    assert len(provider.calls) == 1
    artifacts = SheetArtifacts(learner.username)
    assert len(artifacts.recent()) == 1
    assert artifacts.get(task.result["sheet_id"]) is not None


@pytest.mark.parametrize("extension", ["json", "md"])
def test_an_unreadable_stored_sheet_fails_without_calling_the_model(
    learner, provider, failing_storage, extension
):
    learner.put_note("task-one", NOTE)
    sheet_id = "20261210T090000-abcdef"
    task_id = queue_with_sheet_id(learner, sheet_id)
    SheetArtifacts(learner.username).save(sheet_meta(sheet_id), "# Stored sheet\n\nBody")

    with failing_storage("GetObject", f"{sheet_id}.{extension}"):
        job.run_cheatsheet_generation(task_id)

    task = task_of(task_id)
    assert task.status is TaskStatus.FAILED
    assert "storage is temporarily unavailable" in (task.error_message or "")
    assert provider.calls == []


def test_a_body_stored_without_its_sidecar_is_regenerated_with_the_fixed_sheet_id(learner, provider):
    learner.put_note("task-one", NOTE)
    sheet_id = "20261210T090000-abcdef"
    task_id = queue_with_sheet_id(learner, sheet_id)
    artifacts = SheetArtifacts(learner.username)
    assert UniversalFileHandler.write_file(artifacts._path(sheet_id, "md"), "# Partial", require_s3_sync=True)

    job.run_cheatsheet_generation(task_id)

    task = task_of(task_id)
    assert task.status is TaskStatus.COMPLETED and task.result["sheet_id"] == sheet_id
    stored = artifacts.get(sheet_id)
    assert stored is not None and stored[1].startswith("# Memory sheet")
    assert len(provider.calls) == 1
    assert len(artifacts.recent()) == 1


@pytest.mark.parametrize(
    "response",
    [
        pytest.param(
            {"choices": [{"finish_reason": "length", "message": {"content": "# Half sheet"}}]},
            id="truncated",
        ),
        pytest.param(
            {"choices": [{"finish_reason": "error", "message": {"content": "# Error text"}}]},
            id="finish-reason-error",
        ),
        pytest.param(
            {"choices": [{"error": {"message": "upstream"}, "message": {"content": "# Error text"}}]},
            id="choice-error-in-200",
        ),
        pytest.param(
            {"choices": [{"finish_reason": "refusal", "message": {"content": "# Refused"}}]},
            id="refused",
        ),
    ],
)
def test_a_truncated_errored_or_refused_reply_stores_no_sheet(learner, provider, response):
    learner.put_note("task-one", NOTE)
    provider.response = response
    task_id = queue(learner)

    job.run_cheatsheet_generation(task_id)

    assert task_of(task_id).status is TaskStatus.FAILED
    assert SheetArtifacts(learner.username).recent() == []


def test_a_task_without_a_sheet_id_gets_one_written_to_its_workflow(learner, provider):
    learner.put_note("task-one", NOTE)
    task = task_manager.create_task(
        task_type=TaskType.CHEATSHEET_GENERATION,
        model=MODEL,
        original_filename="Cheat sheet",
        clerk_user_id=learner.clerk_user_id,
    )
    task_manager.update_task_status(
        task.id,
        TaskStatus.PENDING,
        result={
            "workflow": {
                "scope_type": "note",
                "scope_id": "task-one",
                "model": MODEL,
                "provider": "builtin",
            }
        },
    )

    job.run_cheatsheet_generation(task.id)

    finished = task_of(task.id)
    assert finished.status is TaskStatus.COMPLETED
    sheet_id = finished.result["sheet_id"]
    assert finished.result["workflow"]["sheet_id"] == sheet_id
    assert SheetArtifacts(learner.username).get(sheet_id) is not None


def test_a_timed_out_task_returns_without_a_model_call(learner, provider):
    learner.put_note("task-one", NOTE)
    task_id = queue(learner)
    task_manager.update_task_status(task_id, TaskStatus.TIMED_OUT, error_message="worker lost")

    job.run_cheatsheet_generation(task_id)

    assert task_of(task_id).status is TaskStatus.TIMED_OUT
    assert provider.calls == []


def test_a_timeout_at_the_writing_step_stops_before_the_model_call(learner, provider, monkeypatch):
    learner.put_note("task-one", NOTE)
    task_id = queue(learner)
    real_update = task_manager.update_task_status

    def time_out_before_writing(tid, status, **kwargs):
        if kwargs.get("current_step") == "writing":
            real_update(tid, TaskStatus.TIMED_OUT, error_message="worker lost")
        return real_update(tid, status, **kwargs)

    monkeypatch.setattr(task_manager, "update_task_status", time_out_before_writing)

    job.run_cheatsheet_generation(task_id)

    assert task_of(task_id).status is TaskStatus.TIMED_OUT
    assert provider.calls == []


def test_a_task_timed_out_while_the_model_runs_stores_nothing(learner, provider):
    learner.put_note("task-one", NOTE)
    task_id = queue(learner)
    original = provider.__class__.__call__

    def time_out_during_the_call(self, **kwargs):
        task_manager.update_task_status(task_id, TaskStatus.TIMED_OUT, error_message="worker lost")
        return original(self, **kwargs)

    provider.__class__.__call__ = time_out_during_the_call  # type: ignore[method-assign]
    try:
        job.run_cheatsheet_generation(task_id)
    finally:
        provider.__class__.__call__ = original  # type: ignore[method-assign]

    assert task_of(task_id).status is TaskStatus.TIMED_OUT
    assert SheetArtifacts(learner.username).recent() == []


def test_regenerating_after_a_storage_failure_stores_the_paid_reply_without_another_call(
    learner, provider, failing_storage
):
    learner.put_note("task-one", NOTE)
    first_id = queue(learner)
    with failing_storage("PutObject", ".md"):
        job.run_cheatsheet_generation(first_id)
    first = task_of(first_id)
    assert first.status is TaskStatus.FAILED
    assert isinstance(first.result.get("paid_reply"), dict)

    second_id = queue(learner)
    assert second_id != first_id
    job.run_cheatsheet_generation(second_id)

    second = task_of(second_id)
    assert second.status is TaskStatus.COMPLETED
    assert second.result["sheet_id"] == first.result["workflow"]["sheet_id"]
    assert second.result["paid_reply"] is None
    assert len(provider.calls) == 1
    artifacts = SheetArtifacts(learner.username)
    assert len(artifacts.recent()) == 1
    assert artifacts.get(second.result["sheet_id"]) is not None


def test_redelivery_after_a_crash_between_the_body_and_its_meta_stores_the_paid_reply(
    learner, provider, monkeypatch
):
    learner.put_note("task-one", NOTE)
    task_id = queue(learner)
    real_write = UniversalFileHandler.write_file

    def die_before_meta(path, *args, **kwargs):
        if "cheatsheets" in path and path.endswith(".json"):
            raise SystemExit("worker killed")
        return real_write(path, *args, **kwargs)

    monkeypatch.setattr(UniversalFileHandler, "write_file", staticmethod(die_before_meta))
    with pytest.raises(SystemExit):
        job.run_cheatsheet_generation(task_id)

    interrupted = task_of(task_id)
    assert interrupted.status is TaskStatus.PROCESSING
    assert isinstance(interrupted.result.get("paid_reply"), dict)
    monkeypatch.setattr(UniversalFileHandler, "write_file", staticmethod(real_write))

    job.run_cheatsheet_generation(task_id)

    finished = task_of(task_id)
    assert finished.status is TaskStatus.COMPLETED
    assert finished.result["paid_reply"] is None
    assert len(provider.calls) == 1
    artifacts = SheetArtifacts(learner.username)
    assert len(artifacts.recent()) == 1
    assert artifacts.get(finished.result["sheet_id"]) is not None


def test_a_stopped_task_discards_the_paid_reply_without_storing_the_sheet(learner, provider, monkeypatch):
    learner.put_note("task-one", NOTE)
    task_id = queue(learner)
    real_update = task_manager.update_task_status

    def stop_on_paid_reply(tid, status, **kwargs):
        if "paid_reply" in (kwargs.get("result") or {}):
            real_update(tid, TaskStatus.CANCELLED)
        return real_update(tid, status, **kwargs)

    monkeypatch.setattr(task_manager, "update_task_status", stop_on_paid_reply)

    job.run_cheatsheet_generation(task_id)

    task = task_of(task_id)
    assert task.status is TaskStatus.CANCELLED
    assert task.result.get("paid_reply") is None
    assert SheetArtifacts(learner.username).recent() == []


def test_generating_again_after_a_completed_sheet_writes_a_new_sheet(learner, provider):
    learner.put_note("task-one", NOTE)
    first_id = queue(learner)
    job.run_cheatsheet_generation(first_id)
    first = task_of(first_id)

    second_id = queue(learner)

    assert second_id != first_id
    job.run_cheatsheet_generation(second_id)
    second = task_of(second_id)
    assert second.status is TaskStatus.COMPLETED
    assert second.result["sheet_id"] != first.result["sheet_id"]
    assert second.result["paid_reply"] is None
    assert len(provider.calls) == 2
    assert len(SheetArtifacts(learner.username).recent()) == 2
